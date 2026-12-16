import 'dotenv/config';
import express from 'express';
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import { apiRouter } from './src/server/api';
import { vmManager } from './src/server/vmManager';
import { hypervisor } from './src/server/hypervisor';
import { attachNovncWsUpgrade, attachAudioWsUpgrade } from './src/server/novncWsProxy';
import { vncDesktopService } from './src/server/vncService';
import { tunnelManager } from './src/server/tunnel';
import { extractClientIp, isVmOwnedByIp } from './src/server/ipQuota';
import { serverLogger } from './src/server/logger';
import './src/server/credentialPolicy';

function resolveListenPort(): number {
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg.startsWith('--port=')) {
      const cliPort = Number.parseInt(arg.slice('--port='.length), 10);
      if (Number.isInteger(cliPort) && cliPort > 0 && cliPort <= 65535) return cliPort;
    } else if (arg === '--port' && args[i + 1]) {
      const cliPort = Number.parseInt(args[i + 1], 10);
      if (Number.isInteger(cliPort) && cliPort > 0 && cliPort <= 65535) return cliPort;
    }
  }

  const envPort = process.env.PORT ? Number.parseInt(process.env.PORT, 10) : NaN;
  const nginxPort = process.env.NGINX_PORT ? Number.parseInt(process.env.NGINX_PORT, 10) : NaN;
  const defaultAppPort = process.env.DEFAULT_APP_PORT ? Number.parseInt(process.env.DEFAULT_APP_PORT, 10) : 3000;

  if (Number.isInteger(envPort) && envPort > 0 && envPort <= 65535) {
    if (Number.isInteger(nginxPort) && envPort === nginxPort) {
      return Number.isInteger(defaultAppPort) && defaultAppPort > 0 && defaultAppPort <= 65535
        ? defaultAppPort
        : 3000;
    }
    return envPort;
  }

  return Number.isInteger(defaultAppPort) && defaultAppPort > 0 && defaultAppPort <= 65535 ? defaultAppPort : 3000;
}

function resolveListenHost(): string {
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg.startsWith('--host=')) {
      const h = arg.slice('--host='.length).trim();
      if (h) return h;
    } else if (arg === '--host' && args[i + 1]) {
      const h = args[i + 1].trim();
      if (h) return h;
    }
  }
  return process.env.HOST?.trim() || '0.0.0.0';
}

async function startServer() {
  fs.mkdirSync('/tmp/uploads', { recursive: true });
  const app = express();
  app.set('trust proxy', process.env.TRUST_PROXY === 'false' ? false : true);
  const PORT = resolveListenPort();
  const HOST = resolveListenHost();
  const isProd = process.env.NODE_ENV === 'production';

  app.use(express.json());
  app.use((err: Error & { status?: number; type?: string }, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (err && err.type === 'entity.parse.failed') {
      return res.status(400).json({
        success: false,
        code: 'INVALID_JSON',
        error: 'Malformed JSON request body.',
      });
    }
    return next(err);
  });

  // Mount API endpoints
  app.use('/api/v1', apiRouter);

  // Health endpoint
  app.get('/api/health', (_req, res) => {
    res.json({
      status: 'ok',
      service: 'Moon Studio Cloud Windows',
      version: 'BETA',
      timestamp: new Date().toISOString(),
    });
  });

  // Ensure unknown /api/* routes return JSON 404 instead of SPA HTML
  app.use('/api', (_req, res) => {
    res.status(404).json({
      success: false,
      code: 'NOT_FOUND',
      error: 'API endpoint not found.',
    });
  });

  // JSON error handler for /api routes (including Multer upload size/validation errors)
  app.use('/api', (err: Error & { status?: number; code?: string }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const status = err.code === 'LIMIT_FILE_SIZE' ? 413 : err.status && err.status >= 400 ? err.status : 500;
    serverLogger.error('API', `Unhandled API error (${status}): ${err.message}`);
    res.status(status).json({
      success: false,
      code: err.code || 'INTERNAL_ERROR',
      error: status >= 500 ? 'Internal server error.' : err.message,
    });
  });

  // Initialize VM manager & infrastructure in background
  vmManager.initialize().catch((err) => {
    serverLogger.error('Server', `Initialization error: ${err}`);
  });

  // Ensure IPv6-to-IPv4 bridge is ready for XRDP Windows 7 connections
  const { vncBridgeManager } = await import('./src/server/vncBridge');
  vncBridgeManager.ensureBridge(5991).catch((err) => {
    serverLogger.warn('Server', `VNC bridge initialization notice: ${err}`);
  });

  // Ensure real TigerVNC + XFCE4 graphical desktop is warmed for default localhost VM if present
  if (vmManager.getVm('vm-moon-win-01')?.osId === 'debian-12') {
    vncDesktopService.ensureDebianVncDesktop('vm-moon-win-01').catch((err) => {
      serverLogger.warn('noVNC', `TigerVNC startup notice: ${err}`);
    });
  }

  // Start real-time RDP session & event monitor
  const { rdpSessionMonitor } = await import('./src/server/rdpSessionMonitor');
  rdpSessionMonitor.start();

  // Serve real @novnc/novnc ESM library assets directly in both dev and prod
  const novncVendorDir = path.resolve(process.cwd(), isProd ? 'dist/vendor/novnc' : 'public/vendor/novnc');
  const novncVendorFallback = path.resolve(process.cwd(), 'public/vendor/novnc');
  app.use('/vendor/novnc', express.static(fs.existsSync(novncVendorDir) ? novncVendorDir : novncVendorFallback));

  // Explicit standalone noVNC console route (HTTPS port 3000, zero external TCP port needed)
  app.get('/novnc.html', (_req, res, next) => {
    const prodFile = path.resolve(process.cwd(), 'dist', 'novnc.html');
    const pubFile = path.resolve(process.cwd(), 'public', 'novnc.html');
    const targetFile = isProd && fs.existsSync(prodFile) ? prodFile : pubFile;
    if (fs.existsSync(targetFile)) {
      return res.sendFile(targetFile);
    }
    return next();
  });

  // Mount Vite or static dist
  if (!isProd) {
    const { createServer } = await import('vite');
    const vite = await createServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(process.cwd(), 'dist');
    const distIndex = path.join(distPath, 'index.html');
    if (fs.existsSync(distPath) && fs.existsSync(distIndex)) {
      app.use(express.static(distPath));
      app.get('*', (_req, res) => {
        res.sendFile(distIndex);
      });
    } else {
      serverLogger.error('Server', `Production build missing at ${distIndex}. Run "npm run build" before starting in production.`);
      app.get('*', (_req, res) => {
        res.status(503).send('Application build missing. Run "npm run build" before starting in production.');
      });
    }
  }

  const httpServer = http.createServer(app);
  const checkWsVmOwnership = (vmId: string, req: http.IncomingMessage) => {
    const vm = vmManager.getVm(vmId);
    if (!vm) return false;
    const clientIp = extractClientIp(req);
    if (isVmOwnedByIp(vm, clientIp)) return true;
    try {
      const parsed = new URL(req.url || '/', 'http://localhost');
      const shareToken = parsed.searchParams.get('share');
      if (shareToken && vmManager.validateShareToken(vmId, shareToken)) {
        return true;
      }
    } catch {
      // ignore
    }
    return false;
  };

  attachNovncWsUpgrade(
    httpServer,
    async (vmId) => {
      const proc = hypervisor.getVmProcess(vmId);
      if (proc && proc.vncPort) {
        return {
          vmId,
          host: '127.0.0.1',
          port: proc.vncPort,
        };
      }

      const vm = vmManager.getVm(vmId);
      if (vm && vm.osId === 'debian-12' && vm.status !== 'Stopped' && vm.status !== 'Failed') {
        const vncStatus = await vncDesktopService.ensureDebianVncDesktop(vmId);
        if (vncStatus.running) {
          return {
            vmId,
            host: vncStatus.host,
            port: vncStatus.port,
          };
        }
      }

      return null;
    },
    checkWsVmOwnership
  );

  attachAudioWsUpgrade(
    httpServer,
    async (vmId) => {
      const vm = vmManager.getVm(vmId);
      if (!vm || vm.status === 'Stopped' || vm.status === 'Failed') {
        return null;
      }
      const slot = vncDesktopService.getVncSlot(vmId);
      return {
        vmId,
        homeDir: slot?.homeDir || vncDesktopService.getHomeDirForVm(vmId),
      };
    },
    checkWsVmOwnership
  );

  httpServer.listen(PORT, HOST, () => {
    serverLogger.info('Server', `Moon Studio Cloud Windows server listening on ${HOST}:${PORT}`);
    console.log(`Moon Studio Cloud Windows (BETA) active on http://${HOST}:${PORT}`);
  });

  const shutdown = (signal: string) => {
    serverLogger.info('Server', `Received ${signal}, shutting down HTTP server gracefully...`);
    try {
      rdpSessionMonitor.stop();
    } catch {}
    try {
      vmManager.shutdown();
    } catch {}
    try {
      tunnelManager.stop();
    } catch {}
    try {
      vncDesktopService.shutdownAll();
    } catch {}
    httpServer.close(() => {
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));
}

startServer().catch((err) => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});
