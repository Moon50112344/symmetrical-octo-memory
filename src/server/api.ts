import fs from 'node:fs';
import net from 'node:net';
import { Router, Request, Response } from 'express';
import { vmManager } from './vmManager';
import { hypervisor } from './hypervisor';
import { serverLogger, LogLevel, LogEntry } from './logger';
import { probeHostInfrastructure } from './infrastructure';
import { rdpSessionMonitor } from './rdpSessionMonitor';
import { imageManager, SupportedOsId, isSupportedOsId } from './imageManager';
import { vmMetricsCollector } from './metrics';
import multer from 'multer';
import { fileTransferService } from './fileTransfer';
import { appStoreService } from './appStoreService';
import { extractClientIp, checkIpMachineQuota, isVmOwnedByIp, getOwnedVmForIp } from './ipQuota';
import { vncDesktopService } from './vncService';
import { vmAudioService } from './audioService';
import { rfbControlManager } from './rfbControl';
import { sanitizePublicRecord } from './credentialPolicy';

const upload = multer({
  dest: '/tmp/uploads/',
  limits: { fileSize: 500 * 1024 * 1024 }, // 500MB limit
});

export const apiRouter = Router();

const SHARE_SECURITY_WARNING =
  'CẢNH BÁO BẢO MẬT: Bất kỳ ai có liên kết chia sẻ này đều có thể xem và điều khiển trực tiếp màn hình noVNC, bàn phím, chuột, âm thanh và tải tệp vào máy ảo của bạn. Chỉ gửi cho người đáng tin cậy và thu hồi liên kết ngay sau khi xong việc.';

function extractShareToken(req: Request): string {
  const q = req.query?.share;
  if (typeof q === 'string' && q.trim()) return q.trim();
  const h = req.headers['x-share-token'];
  if (typeof h === 'string' && h.trim()) return h.trim();
  if (req.body && typeof req.body.share === 'string' && req.body.share.trim()) {
    return req.body.share.trim();
  }
  return '';
}

function authorizeVmAccess(
  req: Request,
  res: Response,
  vmId: string,
  options?: { requireOwner?: boolean }
) {
  const vm = vmManager.getVm(vmId);
  if (!vm) {
    res.status(404).json({ success: false, error: 'VM not found' });
    return null;
  }
  const clientIp = extractClientIp(req);
  const isOwner = isVmOwnedByIp(vm, clientIp);
  const shareToken = extractShareToken(req);
  const hasValidShare = !isOwner && Boolean(shareToken && vmManager.validateShareToken(vm.id, shareToken));

  if (!isOwner && !hasValidShare) {
    res.status(403).json({
      success: false,
      code: 'IP_OWNERSHIP_FORBIDDEN',
      clientIp,
      ownerIp: vm.ownerIp || '127.0.0.1',
      error: `Địa chỉ IP ${clientIp} không có quyền truy cập máy ảo '${vm.name}' [${vm.id}] của IP khác (1 IP / 1 máy riêng).`,
    });
    return null;
  }

  if (options?.requireOwner && !isOwner) {
    res.status(403).json({
      success: false,
      code: 'SHARE_OWNER_ONLY',
      error: 'Phiên chia sẻ chỉ cho phép điều khiển màn hình và chạy ứng dụng. Thao tác quản trị (xóa, chia sẻ, tắt/tái tạo máy) chỉ dành cho chủ sở hữu.',
    });
    return null;
  }

  return {
    vm,
    clientIp,
    isOwner,
    shareToken: hasValidShare ? shareToken : '',
    accessMode: (isOwner ? 'owner' : 'shared_guest') as 'owner' | 'shared_guest',
  };
}

function requireOwnedVm(req: Request, res: Response, vmId: string) {
  const auth = authorizeVmAccess(req, res, vmId, { requireOwner: true });
  return auth ? auth.vm : null;
}

function resolveScopedVmId(
  req: Request,
  res: Response,
  explicitVmId?: string,
  options?: { requireOwner?: boolean }
): { resolved: boolean; vmId?: string } {
  const trimmed = typeof explicitVmId === 'string' ? explicitVmId.trim() : '';
  if (trimmed) {
    const auth = authorizeVmAccess(req, res, trimmed, options);
    if (!auth) return { resolved: false };
    return { resolved: true, vmId: auth.vm.id };
  }

  const clientIp = extractClientIp(req);
  const owned = getOwnedVmForIp(vmManager.getAllVms(), clientIp);
  if (owned) {
    return { resolved: true, vmId: owned.id };
  }

  const shareToken = extractShareToken(req);
  if (shareToken) {
    const sharedVm = vmManager.getAllVms().find((v) => vmManager.validateShareToken(v.id, shareToken));
    if (sharedVm) {
      if (options?.requireOwner) {
        res.status(403).json({
          success: false,
          code: 'SHARE_OWNER_ONLY',
          error: 'Phiên chia sẻ không được phép thực hiện thao tác quản trị này.',
        });
        return { resolved: false };
      }
      return { resolved: true, vmId: sharedVm.id };
    }
  }

  if (clientIp === '127.0.0.1') {
    return { resolved: true, vmId: undefined };
  }

  res.status(403).json({
    success: false,
    code: 'VM_REQUIRED',
    clientIp,
    error: `Địa chỉ IP ${clientIp} hiện chưa có máy ảo riêng. Vui lòng khởi tạo máy ảo trước khi thao tác tệp hoặc ứng dụng.`,
  });
  return { resolved: false };
}

/**
 * Main User Connection Endpoint (Section VIII & VI)
 * Strictly isolated per client IP: 1 IP / 1 dedicated machine.
 */
apiRouter.get('/connection', async (req: Request, res: Response) => {
  const clientIp = extractClientIp(req);
  const ipQuota = checkIpMachineQuota(vmManager.getAllVms(), clientIp, 1);
  const info = vmManager.getPublicConnectionInfo(clientIp, req.get('host'));
  if (!info) {
    return res.json({
      success: true,
      hasMachine: false,
      clientIp,
      ipQuota,
      ipAddress: '',
      port: 3389,
      username: '',
      password: '',
      status: 'Unallocated',
      novncUrl: '/novnc.html',
      networkNotice: `IP ${clientIp} hiện chưa có máy ảo riêng (0/1). Hãy khởi tạo máy ảo riêng cho IP này.`,
    });
  }

  return res.json({
    success: true,
    hasMachine: true,
    clientIp,
    ipAddress: info.ipAddress,
    realEgressIp: info.realEgressIp,
    ingressHost: info.ingressHost,
    port: info.port,
    publicEndpoint: info.publicEndpoint,
    connectionAddress: info.connectionAddress,
    novncUrl: `/novnc.html?vmId=${encodeURIComponent(info.vmId)}`,
    ipQuota,
    username: info.username,
    password: info.password,
    status: info.status,
    lifecycleState: info.lifecycleState,
    lifecycleLabel: info.lifecycleLabel,
    vmId: info.vmId,
    osId: info.osId,
    osName: info.osName,
    isVerified: info.isVerified,
    directTcpBlocked: info.directTcpBlocked,
    ipProvider: info.ipProvider,
    isBackupProvider: info.isBackupProvider,
    refusedProviders: info.refusedProviders,
    installCompleted: info.installCompleted,
    bootMode: info.bootMode,
    hardwareProfile: info.hardwareProfile,
    oomDetected: info.oomDetected,
    remediation: info.remediation,
    securityWarning: info.securityWarning,
    failureReason: info.failureReason,
    statusMessage: info.statusMessage,
    networkNotice: info.networkNotice,
  });
});

/**
 * Per-IP single-machine quota check (1 active VM per client IP until deleted)
 */
apiRouter.get('/ip-quota', (req: Request, res: Response) => {
  const clientIp = extractClientIp(req);
  const quota = checkIpMachineQuota(vmManager.getAllVms(), clientIp, 1);
  return res.json({ success: true, ...quota });
});

/**
 * Real-time VM vCPU & Memory Metrics Endpoint
 * Used by Recharts component to render live utilization charts
 */
apiRouter.get('/vm/metrics', (req: Request, res: Response) => {
  const vmId = req.query.vmId as string | undefined;
  const metrics = vmMetricsCollector.getMetrics(vmId);
  return res.json(metrics);
});

/**
 * Operating System Catalog Endpoint (Section IV)
 * Returns supported OS definitions: Debian 12, Windows 10, and Windows 7
 */
apiRouter.get('/os-list', (_req: Request, res: Response) => {
  const catalog = imageManager.getOsCatalog();
  return res.json({ success: true, osList: catalog });
});

/**
 * ISO & Image Status Endpoint (Section VI)
 */
apiRouter.get('/images', (_req: Request, res: Response) => {
  const images = imageManager.getAllImageStatuses();
  return res.json({ success: true, autoDownloader: 'dockurr/windows', images });
});

apiRouter.post('/images/:osId/download', (req: Request, res: Response) => {
  const { osId } = req.params;
  if (!isSupportedOsId(osId)) {
    return res.status(400).json({ success: false, error: `Invalid osId '${osId}'` });
  }
  if (osId === 'debian-12') {
    return res.status(400).json({ success: false, error: 'Debian 12 runs natively on container host and does not require ISO download.' });
  }
  const result = imageManager.startBackgroundDownload(osId);
  if (result.error) {
    return res.status(422).json({
      success: false,
      error: result.error,
      image: result.status,
    });
  }
  return res.status(result.started ? 202 : 200).json({
    success: true,
    started: result.started,
    alreadyRunning: result.alreadyRunning,
    image: result.status,
  });
});

apiRouter.post('/images/:osId/abort', (req: Request, res: Response) => {
  const { osId } = req.params;
  if (!isSupportedOsId(osId)) {
    return res.status(400).json({ success: false, error: `Invalid osId '${osId}'` });
  }
  const aborted = imageManager.abortActiveDownload(osId);
  return res.json({
    success: true,
    aborted,
    image: imageManager.getImageStatus(osId),
  });
});

apiRouter.post('/images/:osId/verify', async (req: Request, res: Response) => {
  const { osId } = req.params;
  if (!isSupportedOsId(osId)) {
    return res.status(400).json({ success: false, error: `Invalid osId '${osId}'` });
  }
  const status = await imageManager.verifyLocalIso(osId);
  return res.json({
    success: status.checksumStatus !== 'MISMATCH',
    image: status,
  });
});

apiRouter.delete('/images/:osId', (req: Request, res: Response) => {
  const { osId } = req.params;
  if (!isSupportedOsId(osId)) {
    return res.status(400).json({ success: false, error: `Invalid osId '${osId}'` });
  }
  if (osId === 'debian-12') {
    return res.status(400).json({ success: false, error: 'Cannot delete Debian 12 native host marker.' });
  }
  const activeUsingIso = vmManager.getAllVms().some(
    (vm) =>
      vm.osId === osId &&
      !vm.installCompleted &&
      (vm.status === 'Queued' ||
        vm.status === 'Preparing' ||
        vm.status === 'Downloading Image' ||
        vm.status === 'Creating Disk' ||
        vm.status === 'Installing' ||
        vm.status === 'Booting')
  );
  if (activeUsingIso) {
    return res.status(409).json({
      success: false,
      error: `Không thể xóa ISO ${osId} vì đang có máy ảo sử dụng để cài đặt.`,
    });
  }
  const removed = imageManager.deleteCachedIso(osId);
  return res.json({
    success: true,
    removed,
    image: imageManager.getImageStatus(osId),
  });
});

/**
 * Infrastructure Audit Endpoint (Section III)
 */
apiRouter.get('/infra', (_req: Request, res: Response) => {
  const report = probeHostInfrastructure();
  return res.json({ success: true, report });
});

/**
 * Server Logs Endpoint - Query historical logs (Section V & Phần 2)
 */
apiRouter.get('/logs', (req: Request, res: Response) => {
  const limit = req.query.limit ? parseInt(req.query.limit as string, 10) : 200;
  const level = req.query.level as LogLevel | undefined;
  const component = req.query.component as string | undefined;
  const vmId = req.query.vmId as string | undefined;

  const logs = serverLogger.getLogs({ limit, level, component, vmId });
  return res.json({ success: true, logs });
});

/**
 * Real-time Server Logs SSE Streaming Endpoint (Phần 2.3)
 */
apiRouter.get('/logs/stream', (req: Request, res: Response) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  const initialLogs = serverLogger.getLogs({ limit: 50 });
  res.write(`event: init\ndata: ${JSON.stringify(initialLogs)}\n\n`);

  const onLog = (entry: LogEntry) => {
    res.write(`data: ${JSON.stringify(entry)}\n\n`);
  };

  serverLogger.on('log', onLog);

  const pingInterval = setInterval(() => {
    res.write(': ping\n\n');
  }, 15000);

  req.on('close', () => {
    clearInterval(pingInterval);
    serverLogger.off('log', onLog);
  });
});

/**
 * Real Host Diagnostics - checks ports and real system state
 */
apiRouter.post('/logs/diagnostic', async (_req: Request, res: Response) => {
  const result = await rdpSessionMonitor.runRealHostDiagnostic();
  return res.json({ success: true, result });
});

/**
 * Real Cloud Web Terminal / Interactive Shell Execution (100% Real, zero fake)
 */
apiRouter.post('/terminal/exec', async (req: Request, res: Response) => {
  const clientIp = extractClientIp(req);
  const shareToken = extractShareToken(req);
  const owned = getOwnedVmForIp(vmManager.getAllVms(), clientIp);
  if (shareToken && !owned) {
    return res.status(403).json({
      success: false,
      code: 'SHARE_OWNER_ONLY',
      error: 'Phiên chia sẻ không được phép sử dụng Cloud Web Terminal.',
    });
  }
  if (clientIp !== '127.0.0.1' && !owned) {
    return res.status(403).json({
      success: false,
      code: 'VM_REQUIRED',
      clientIp,
      error: `Địa chỉ IP ${clientIp} chưa có máy ảo riêng để thực thi lệnh Cloud Web Terminal.`,
    });
  }

  const cmd = (req.body?.command || '').trim();
  if (!cmd) {
    return res.status(400).json({ success: false, error: 'Câu lệnh không được để trống.' });
  }

  // Prevent destructive commands on container root filesystem
  if (/rm\s+-rf\s+\/($|\s)/.test(cmd)) {
    return res.status(403).json({ success: false, error: 'Lệnh xóa hệ thống bị chặn để bảo vệ máy chủ.' });
  }

  let execCwd: string | undefined;
  if (owned) {
    fileTransferService.ensureDefaultDirs(owned.id);
    execCwd = fileTransferService.getBaseHomeForVm(owned.id);
  }

  const { exec } = await import('node:child_process');
  const startTime = Date.now();
  exec(cmd, { timeout: 8000, maxBuffer: 1024 * 512, ...(execCwd ? { cwd: execCwd } : {}) }, (err, stdout, stderr) => {
    const durationMs = Date.now() - startTime;
    serverLogger.info('WebTerminal', `Executed: "${cmd.substring(0, 50)}" (${durationMs}ms, exit: ${err ? err.code || 1 : 0})`);
    return res.json({
      success: !err || err.code === 0,
      stdout: stdout || '',
      stderr: stderr || (err ? err.message : ''),
      exitCode: err ? (err.code || 1) : 0,
      durationMs,
    });
  });
});

/**
 * Real Live System Metrics
 */
apiRouter.get('/system-info', async (_req: Request, res: Response) => {
  const os = await import('node:os');
  const cpus = os.cpus();
  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  const usedMem = totalMem - freeMem;

  return res.json({
    success: true,
    system: {
      hostname: os.hostname(),
      platform: os.platform(),
      release: os.release(),
      uptime: os.uptime(),
      cpuModel: cpus[0]?.model || 'Cloud vCPU',
      cores: cpus.length,
      totalRamMb: Math.round(totalMem / 1024 / 1024),
      freeRamMb: Math.round(freeMem / 1024 / 1024),
      usedRamPercent: Math.round((usedMem / totalMem) * 100),
      loadAvg: os.loadavg(),
    },
  });
});

/**
 * Genuine RDP Connection Profile (.rdp file)
 */
apiRouter.get('/rdp-download', (req: Request, res: Response) => {
  const clientIp = extractClientIp(req);
  const info = vmManager.getPublicConnectionInfo(clientIp, req.get('host'));
  if (!info) {
    return res.status(404).send('VM not available for your IP');
  }

  const rdpContent = [
    `full address:s:${info.ipAddress}:${info.port || 3389}`,
    `username:s:${info.username}`,
    `prompt for credentials:i:1`,
    `administrative session:i:1`,
    `screen mode id:i:2`,
    `use multimon:i:0`,
    `desktopwidth:i:1440`,
    `desktopheight:i:900`,
    `session bpp:i:32`,
    `compression:i:1`,
    `keyboardhook:i:2`,
    `audiomode:i:0`,
    `redirectprinters:i:0`,
    `redirectcomports:i:0`,
    `redirectsmartcards:i:0`,
    `redirectclipboard:i:1`,
    `redirectposdevices:i:0`,
    `drivestoredirect:s:`,
    `autoreconnection enabled:i:1`,
    `authentication level:i:2`,
    `negotiate security layer:i:1`,
  ].join('\r\n');

  res.setHeader('Content-Type', 'application/x-rdp');
  res.setHeader('Content-Disposition', `attachment; filename="MoonStudio-${info.vmId}.rdp"`);
  return res.send(rdpContent);
});

/**
 * VM Management Endpoints (Section IV & V)
 */
apiRouter.get('/vms', (req: Request, res: Response) => {
  const clientIp = extractClientIp(req);
  const vms = vmManager
    .getAllVms()
    .filter((vm) => isVmOwnedByIp(vm, clientIp))
    .map((vm) =>
      vm.isPolicyManaged || vm.isApiManaged ? sanitizePublicRecord(vm as unknown as Record<string, unknown>) : vm
    );
  return res.json({ success: true, clientIp, vms });
});

apiRouter.post('/vms', async (req: Request, res: Response) => {
  const { osId, name, cores, memoryMb, diskGb } = req.body || {};

  // Strict validation of allowed OS IDs
  if (!isSupportedOsId(osId)) {
    return res.status(400).json({
      success: false,
      error: `Hệ điều hành không hợp lệ: '${osId}'. Hệ thống chỉ hỗ trợ 'debian-12', 'windows-10', hoặc 'windows-7'.`,
    });
  }

  const parsedCores = cores !== undefined ? Number(cores) : undefined;
  const parsedMemoryMb = memoryMb !== undefined ? Number(memoryMb) : undefined;
  const parsedDiskGb = diskGb !== undefined ? Number(diskGb) : undefined;
  if (
    (parsedCores !== undefined && (!Number.isFinite(parsedCores) || parsedCores < 1 || parsedCores > 8)) ||
    (parsedMemoryMb !== undefined && (!Number.isFinite(parsedMemoryMb) || parsedMemoryMb < 512 || parsedMemoryMb > 16384)) ||
    (parsedDiskGb !== undefined && (!Number.isFinite(parsedDiskGb) || parsedDiskGb < 10 || parsedDiskGb > 200))
  ) {
    return res.status(400).json({
      success: false,
      code: 'INVALID_SPECS',
      error: 'Thông số phần cứng không hợp lệ (Cores: 1-8, RAM: 512-16384 MB, Disk: 10-200 GB).',
    });
  }

  const clientIp = extractClientIp(req);
  const quota = checkIpMachineQuota(vmManager.getAllVms(), clientIp, 1);
  if (!quota.allowed) {
    return res.status(409).json({
      success: false,
      code: 'IP_MACHINE_LIMIT_REACHED',
      clientIp: quota.clientIp,
      activeCount: quota.activeCount,
      maxMachines: quota.maxMachines,
      existingVm: quota.existingVm,
      error: quota.error,
    });
  }

  const safeName = typeof name === 'string' && name.trim() ? name.trim().slice(0, 80) : undefined;
  const preflight = vmManager.checkProvisioningPreflight(osId, parsedMemoryMb);
  if (!preflight.ready) {
    return res.status(422).json({
      success: false,
      code: preflight.code || 'PREFLIGHT_FAILED',
      error: preflight.error,
      remediation: preflight.remediation,
      kvmAvailable: preflight.kvmAvailable,
    });
  }

  try {
    const vm = await vmManager.createVm({
      osId: osId as SupportedOsId,
      name: safeName,
      cores: parsedCores,
      memoryMb: parsedMemoryMb,
      diskGb: parsedDiskGb,
      ownerIp: quota.clientIp,
    });
    if (quota.clientIp === '127.0.0.1') {
      vmManager.setPrimaryVm(vm.id);
    }
    return res.status(201).json({ success: true, vm, clientIp: quota.clientIp });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return res.status(500).json({ success: false, error: msg });
  }
});

apiRouter.get('/vms/:id', (req: Request, res: Response) => {
  const vm = requireOwnedVm(req, res, req.params.id);
  if (!vm) return;
  const safeVm =
    vm.isPolicyManaged || vm.isApiManaged
      ? sanitizePublicRecord(vm as unknown as Record<string, unknown>)
      : vm;
  return res.json({ success: true, vm: safeVm });
});

apiRouter.post('/vms/:id/select', (req: Request, res: Response) => {
  const vm = requireOwnedVm(req, res, req.params.id);
  if (!vm) return;
  const ok = vmManager.setPrimaryVm(vm.id);
  if (!ok) return res.status(404).json({ success: false, error: 'VM not found' });
  return res.json({ success: true });
});

apiRouter.post('/vms/:id/start', async (req: Request, res: Response) => {
  const vm = requireOwnedVm(req, res, req.params.id);
  if (!vm) return;
  const ok = await vmManager.startVm(vm.id);
  return res.json({ success: ok });
});

apiRouter.post('/vms/:id/shutdown', async (req: Request, res: Response) => {
  const vm = requireOwnedVm(req, res, req.params.id);
  if (!vm) return;
  const ok = await vmManager.shutdownVm(vm.id);
  return res.json({ success: ok });
});

apiRouter.post('/vms/:id/restart', async (req: Request, res: Response) => {
  const vm = requireOwnedVm(req, res, req.params.id);
  if (!vm) return;
  const ok = await vmManager.restartVm(vm.id);
  return res.json({ success: ok });
});

apiRouter.post('/vms/:id/stop', async (req: Request, res: Response) => {
  const vm = requireOwnedVm(req, res, req.params.id);
  if (!vm) return;
  const ok = await vmManager.stopVm(vm.id);
  return res.json({ success: ok });
});

apiRouter.post('/vms/:id/force-stop', async (req: Request, res: Response) => {
  const vm = requireOwnedVm(req, res, req.params.id);
  if (!vm) return;
  const ok = await vmManager.forceStopVm(vm.id);
  return res.json({ success: ok });
});

apiRouter.post('/vms/:id/delete', async (req: Request, res: Response) => {
  const vm = requireOwnedVm(req, res, req.params.id);
  if (!vm) return;
  const ok = await vmManager.deleteVm(vm.id);
  return res.json({ success: ok, deletedVmId: vm.id });
});

apiRouter.delete('/vms/:id', async (req: Request, res: Response) => {
  const vm = requireOwnedVm(req, res, req.params.id);
  if (!vm) return;
  const ok = await vmManager.deleteVm(vm.id);
  return res.json({ success: ok, deletedVmId: vm.id });
});

/**
 * Session Sharing Endpoints (Owner creates/copies/revokes temporary ?share=<token> link)
 */
apiRouter.get('/vms/:id/share', (req: Request, res: Response) => {
  const vm = requireOwnedVm(req, res, req.params.id);
  if (!vm) return;
  const session = vmManager.getShareSessionForVm(vm.id);
  return res.json({
    success: true,
    active: Boolean(session),
    session,
    sharePath: session ? `/novnc.html?vmId=${encodeURIComponent(vm.id)}&share=${encodeURIComponent(session.token)}` : null,
    warning: SHARE_SECURITY_WARNING,
  });
});

apiRouter.post('/vms/:id/share', (req: Request, res: Response) => {
  const auth = authorizeVmAccess(req, res, req.params.id, { requireOwner: true });
  if (!auth) return;
  const session = vmManager.createShareSession(auth.vm.id, auth.clientIp);
  return res.status(200).json({
    success: true,
    active: true,
    token: session.token,
    session,
    sharePath: `/novnc.html?vmId=${encodeURIComponent(auth.vm.id)}&share=${encodeURIComponent(session.token)}`,
    warning: SHARE_SECURITY_WARNING,
  });
});

apiRouter.delete('/vms/:id/share', (req: Request, res: Response) => {
  const vm = requireOwnedVm(req, res, req.params.id);
  if (!vm) return;
  const revoked = vmManager.revokeShareSession(vm.id);
  return res.json({ success: true, revoked });
});

/**
 * noVNC Console & Isolated Audio Transport Discovery Endpoint
 */
apiRouter.get('/vms/:id/novnc-info', async (req: Request, res: Response) => {
  const auth = authorizeVmAccess(req, res, req.params.id);
  if (!auth) return;
  const { vm, isOwner, accessMode, shareToken, clientIp } = auth;

  const proc = hypervisor.getVmProcess(vm.id);
  let resolvedVncPort: number | undefined = proc?.vncPort;
  let vncAvailable = false;
  let vncSource: 'qemu' | 'tigervnc-xfce4' | null = null;
  let desktopName: string | null = null;
  let resolvedDisplay: string | null = null;

  if (resolvedVncPort && Number.isInteger(resolvedVncPort)) {
    vncAvailable = await vncDesktopService.isPortOpen(resolvedVncPort, '127.0.0.1', 600);
    if (vncAvailable) {
      vncSource = 'qemu';
      desktopName = `${vm.osName} (QEMU VNC)`;
    }
  }

  let homeDir = vncDesktopService.getHomeDirForVm(vm.id);
  if (!vncAvailable && vm.osId === 'debian-12' && vm.status !== 'Stopped' && vm.status !== 'Failed') {
    const vncStatus = await vncDesktopService.ensureDebianVncDesktop(vm.id);
    homeDir = vncStatus.homeDir;
    if (vncStatus.running) {
      vncAvailable = true;
      resolvedVncPort = vncStatus.port;
      resolvedDisplay = vncStatus.display;
      vncSource = 'tigervnc-xfce4';
      desktopName = vncStatus.desktop;
    }
  }

  vmAudioService.ensureVmAudioSetup(vm.id, homeDir);
  const qmpSocket = proc?.qmpSocketPath || `/tmp/qmp-${vm.id}.sock`;
  const qmpAvailable = Boolean(proc?.pid && fs.existsSync(qmpSocket));
  const shareQs = shareToken ? `&share=${encodeURIComponent(shareToken)}` : '';
  const shareOnlyQs = shareToken ? `?share=${encodeURIComponent(shareToken)}` : '';
  const streamCapable = Boolean((vncAvailable && resolvedDisplay && vncDesktopService.isFfmpegAvailable()) || qmpAvailable);
  const jpgCapable = Boolean(
    (vncAvailable && resolvedDisplay && (vncDesktopService.isFfmpegAvailable() || fs.existsSync('/usr/bin/import'))) ||
      qmpAvailable
  );

  return res.json({
    success: true,
    vmId: vm.id,
    name: vm.name,
    osId: vm.osId,
    osName: vm.osName,
    status: vm.status,
    lifecycleState: vm.lifecycleState,
    vncAvailable,
    vncPort: resolvedVncPort || null,
    vncDisplay: resolvedDisplay,
    vncSource,
    desktopName,
    qmpAvailable,
    streamAvailable: streamCapable,
    jpgAvailable: jpgCapable,
    screenJpgPath: `/api/v1/vms/${encodeURIComponent(vm.id)}/screen.jpg${shareOnlyQs}`,
    streamMjpegPath: `/api/v1/vms/${encodeURIComponent(vm.id)}/stream.mjpeg${shareOnlyQs}`,
    vncInputPath: `/api/v1/vms/${encodeURIComponent(vm.id)}/vnc-input${shareOnlyQs}`,
    wsPath: `/ws/novnc?vmId=${encodeURIComponent(vm.id)}${shareQs}`,
    audioAvailable: vmAudioService.isAudioPipelineAvailable(),
    audioWsPath: `/ws/audio?vmId=${encodeURIComponent(vm.id)}${shareQs}`,
    audioSampleRate: 44100,
    audioChannels: 2,
    novncUrl: `/novnc.html?vmId=${encodeURIComponent(vm.id)}${shareQs}`,
    clientIp,
    ownerIp: vm.ownerIp || null,
    accessMode,
    isOwner,
    isSharedGuest: !isOwner,
    canManagePower: isOwner,
    shareWarning: !isOwner
      ? 'Cảnh báo: Bạn đang điều khiển phiên máy ảo được chia sẻ từ chủ sở hữu. Mọi thao tác trên màn hình đều hiển thị trực tiếp và các quyền quản trị máy bị khóa.'
      : null,
    shareSecurityNotice: isOwner
      ? SHARE_SECURITY_WARNING
      : 'Cảnh báo: Bạn đang điều khiển phiên máy ảo được chia sẻ từ chủ sở hữu. Mọi thao tác trên màn hình đều hiển thị trực tiếp và các quyền quản trị máy bị khóa.',
  });
});

apiRouter.post('/vms/:id/audio-test', async (req: Request, res: Response) => {
  const auth = authorizeVmAccess(req, res, req.params.id);
  if (!auth) return;
  const slot = vncDesktopService.getVncSlot(auth.vm.id);
  const homeDir = slot?.homeDir || vncDesktopService.getHomeDirForVm(auth.vm.id);
  const result = await vmAudioService.playVerificationChime(auth.vm.id, homeDir);
  return res.json({
    success: result.success,
    vmId: auth.vm.id,
    message: result.message,
  });
});

apiRouter.post('/vms/:id/rebuild', async (req: Request, res: Response) => {
  const vmRecord = requireOwnedVm(req, res, req.params.id);
  if (!vmRecord) return;
  const vm = await vmManager.rebuildVm(vmRecord.id);
  return res.json({ success: !!vm, vm });
});

/**
 * Reload IP / Endpoint Rotation Endpoint (Section VI & User Request)
 * Rotates public IP/port via tunnel reload and updates VM state
 */
apiRouter.post('/reload-ip', async (req: Request, res: Response) => {
  const requestedVmId = (req.body?.vmId as string) || undefined;
  const preferBackup = Boolean(req.body?.preferBackup);
  const clientIp = extractClientIp(req);

  let resolvedVmId = requestedVmId;
  if (requestedVmId) {
    const vm = requireOwnedVm(req, res, requestedVmId);
    if (!vm) return;
    resolvedVmId = vm.id;
  } else {
    const owned = getOwnedVmForIp(vmManager.getAllVms(), clientIp);
    if (!owned) {
      return res.status(404).json({
        success: false,
        error: `IP ${clientIp} hiện chưa có máy ảo nào để đổi cổng/IP.`,
      });
    }
    resolvedVmId = owned.id;
  }

  try {
    const result = await vmManager.reloadIp(resolvedVmId, { preferBackup });
    return res.json({
      success: true,
      mode: result.mode,
      provider: result.provider,
      backupUsed: result.backupUsed,
      refusedProviders: result.refusedProviders,
      relayAvailable: result.relayAvailable,
      relayNotice: result.relayNotice,
      vm: result.vm,
      oldEndpoint: result.oldEndpoint,
      newEndpoint: result.newEndpoint,
      connectionAddress: result.newEndpoint,
      ipAddress: result.vm.ipAddress,
      port: result.port,
      message: result.relayAvailable
        ? `Đã cấp phát địa chỉ IP & Cổng mới thành công: ${result.newEndpoint}`
        : result.relayNotice || `Đã cập nhật IP Egress thật: ${result.newEndpoint}`,
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    serverLogger.error('API', `Reload IP failed: ${msg}`);
    return res.status(500).json({ success: false, error: msg });
  }
});

apiRouter.post('/vms/:id/reload-ip', async (req: Request, res: Response) => {
  const ownedVm = requireOwnedVm(req, res, req.params.id);
  if (!ownedVm) return;
  const preferBackup = Boolean(req.body?.preferBackup);
  try {
    const result = await vmManager.reloadIp(ownedVm.id, { preferBackup });
    return res.json({
      success: true,
      mode: result.mode,
      provider: result.provider,
      backupUsed: result.backupUsed,
      refusedProviders: result.refusedProviders,
      relayAvailable: result.relayAvailable,
      relayNotice: result.relayNotice,
      vm: result.vm,
      oldEndpoint: result.oldEndpoint,
      newEndpoint: result.newEndpoint,
      connectionAddress: result.newEndpoint,
      ipAddress: result.vm.ipAddress,
      port: result.port,
      message: result.relayAvailable
        ? `Đã cấp phát địa chỉ IP & Cổng mới cho ${result.vm.name}: ${result.newEndpoint}`
        : result.relayNotice || `Đã cập nhật IP Egress thật cho ${result.vm.name}: ${result.newEndpoint}`,
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    serverLogger.error('API', `Reload IP for ${req.params.id} failed: ${msg}`);
    return res.status(500).json({ success: false, error: msg });
  }
});

/**
 * Real VM Framebuffer Screenshot Endpoint (QMP Screendump -> Fast In-Memory PNG)
 */
apiRouter.get('/vms/:id/screenshot', async (req: Request, res: Response) => {
  const vm = requireOwnedVm(req, res, req.params.id);
  if (!vm) return;
  const id = vm.id;
  const shot = await hypervisor.takeScreenshotBuffer(id);
  if (!shot) {
    return res.status(404).json({ success: false, error: 'Framebuffer not available or VM not running' });
  }
  res.setHeader('Content-Type', shot.mimeType);
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  if (shot.width > 0 && shot.height > 0) {
    res.setHeader('X-Framebuffer-Width', String(shot.width));
    res.setHeader('X-Framebuffer-Height', String(shot.height));
  }
  return res.send(shot.buffer);
});

async function resolveVmDisplayTarget(vmId: string, osId: string, status: string) {
  const proc = hypervisor.getVmProcess(vmId);
  if (proc?.vncPort && Number.isInteger(proc.vncPort)) {
    const open = await vncDesktopService.isPortOpen(proc.vncPort, '127.0.0.1', 450);
    if (open) {
      return { source: 'qemu' as const, vncPort: proc.vncPort, display: null as string | null };
    }
  }
  if (osId === 'debian-12' && status !== 'Stopped' && status !== 'Failed') {
    const vncStatus = await vncDesktopService.ensureDebianVncDesktop(vmId);
    if (vncStatus.running) {
      return { source: 'tigervnc-xfce4' as const, vncPort: vncStatus.port, display: vncStatus.display };
    }
  }
  return null;
}

/**
 * Lightweight JPG Snapshot Endpoint (for JPG Polling Mode or Instant Snapshot Download)
 */
apiRouter.get('/vms/:id/screen.jpg', async (req: Request, res: Response) => {
  const auth = authorizeVmAccess(req, res, req.params.id);
  if (!auth) return;
  const { vm } = auth;
  const quality = Math.max(20, Math.min(98, Number(req.query.q) || 75));
  const maxWidthRaw = Number(req.query.w);
  const maxWidth = Number.isFinite(maxWidthRaw) && maxWidthRaw >= 320 ? Math.min(1920, maxWidthRaw) : undefined;
  const download = req.query.download === '1' || req.query.download === 'true';

  const target = await resolveVmDisplayTarget(vm.id, vm.osId, vm.status);
  if (target?.source === 'tigervnc-xfce4' && target.display) {
    const jpgBuf = await vncDesktopService.captureX11Jpeg(target.display, { quality, maxWidth });
    if (jpgBuf) {
      const dims = await rfbControlManager.getDimensions(vm.id, '127.0.0.1', target.vncPort);
      res.setHeader('Content-Type', 'image/jpeg');
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
      res.setHeader('X-Screen-Width', String(dims.width));
      res.setHeader('X-Screen-Height', String(dims.height));
      if (download) {
        res.setHeader('Content-Disposition', `attachment; filename="moon-desktop-${vm.id}.jpg"`);
      }
      return res.send(jpgBuf);
    }
  }

  const shot = await hypervisor.takeScreenshotBuffer(vm.id);
  if (shot) {
    const jpgBuf = await vncDesktopService.convertPngToJpeg(shot.buffer, { quality, maxWidth });
    if (jpgBuf) {
      res.setHeader('Content-Type', 'image/jpeg');
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
      if (shot.width > 0 && shot.height > 0) {
        res.setHeader('X-Screen-Width', String(shot.width));
        res.setHeader('X-Screen-Height', String(shot.height));
      }
      if (download) {
        res.setHeader('Content-Disposition', `attachment; filename="moon-desktop-${vm.id}.jpg"`);
      }
      return res.send(jpgBuf);
    }
  }

  return res.status(503).json({
    success: false,
    code: 'SCREEN_CAPTURE_UNAVAILABLE',
    error: 'Màn hình đồ họa hoặc ffmpeg x11grab hiện chưa sẵn sàng trên máy chủ này.',
  });
});

/**
 * Live MJPEG Stream Endpoint (`multipart/x-mixed-replace; boundary=moonframe`)
 */
apiRouter.get('/vms/:id/stream.mjpeg', async (req: Request, res: Response) => {
  const auth = authorizeVmAccess(req, res, req.params.id);
  if (!auth) return;
  const { vm } = auth;
  const fps = Math.max(2, Math.min(25, Math.round(Number(req.query.fps) || 12)));
  const quality = Math.max(20, Math.min(95, Math.round(Number(req.query.q) || 68)));
  const maxWidthRaw = Number(req.query.w);
  const maxWidth = Number.isFinite(maxWidthRaw) && maxWidthRaw >= 320 ? Math.min(1920, maxWidthRaw) : undefined;
  const boundary = 'moonframe';

  const target = await resolveVmDisplayTarget(vm.id, vm.osId, vm.status);
  if (target?.source === 'tigervnc-xfce4' && target.display) {
    const proc = vncDesktopService.spawnX11MjpegStream(target.display, { fps, quality, maxWidth, boundary });
    if (!proc || !proc.stdout) {
      return res.status(503).json({
        success: false,
        code: 'STREAM_UNAVAILABLE',
        error: 'ffmpeg không sẵn sàng để truyền luồng MJPEG.',
      });
    }

    res.status(200);
    res.setHeader('Content-Type', `multipart/x-mixed-replace; boundary=${boundary}`);
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    let closed = false;
    const stopProc = () => {
      if (closed) return;
      closed = true;
      try {
        proc.stdout?.unpipe(res);
      } catch {}
      try {
        if (proc.exitCode === null) proc.kill('SIGKILL');
      } catch {}
    };

    proc.stdout.pipe(res, { end: false });
    proc.on('close', () => {
      if (!closed && !res.writableEnded) {
        try {
          res.end();
        } catch {}
      }
      closed = true;
    });
    proc.on('error', stopProc);
    req.on('close', stopProc);
    res.on('close', stopProc);
    res.on('error', stopProc);
    return;
  }

  // Fallback for QEMU VMs (QMP PNG -> MJPEG loop)
  const testShot = await hypervisor.takeScreenshotBuffer(vm.id);
  if (!testShot) {
    return res.status(503).json({
      success: false,
      code: 'STREAM_UNAVAILABLE',
      error: 'Máy ảo chưa bật hiển thị đồ họa để truyền stream.',
    });
  }

  res.status(200);
  res.setHeader('Content-Type', `multipart/x-mixed-replace; boundary=${boundary}`);
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  let closed = false;
  req.on('close', () => {
    closed = true;
  });
  res.on('close', () => {
    closed = true;
  });

  const frameDelayMs = Math.max(40, Math.round(1000 / fps));
  while (!closed && !res.writableEnded) {
    const started = Date.now();
    const shot = await hypervisor.takeScreenshotBuffer(vm.id);
    if (closed || res.writableEnded) break;
    if (shot) {
      const jpg = await vncDesktopService.convertPngToJpeg(shot.buffer, { quality, maxWidth });
      if (jpg && !closed && !res.writableEnded) {
        const header = `--${boundary}\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpg.length}\r\n\r\n`;
        res.write(header);
        res.write(jpg);
        res.write('\r\n');
      }
    }
    const elapsed = Date.now() - started;
    const wait = Math.max(15, frameDelayMs - elapsed);
    await new Promise((r) => setTimeout(r, wait));
  }
  if (!res.writableEnded) {
    try {
      res.end();
    } catch {}
  }
});

/**
 * Lightweight VNC RFB Control Input Endpoint for Stream (MJPEG) & JPG Snapshot Modes
 * Forwards mouse move/click/down/up/wheel and keysyms directly over local RFB control socket.
 */
apiRouter.post('/vms/:id/vnc-input', async (req: Request, res: Response) => {
  const auth = authorizeVmAccess(req, res, req.params.id);
  if (!auth) return;
  const { vm } = auth;
  const body = req.body || {};
  const inputType = typeof body.type === 'string' ? body.type : '';

  const target = await resolveVmDisplayTarget(vm.id, vm.osId, vm.status);
  if (!target?.vncPort) {
    return res.status(503).json({ success: false, error: 'VNC target unavailable for input forwarding' });
  }

  const mouseActionMap: Record<string, 'move' | 'click' | 'down' | 'up' | 'wheel'> = {
    mouse_move: 'move',
    mouse_click: 'click',
    mouse_down: 'down',
    mouse_up: 'up',
    mouse_wheel: 'wheel',
  };
  const mouseAction = mouseActionMap[inputType];
  if (mouseAction) {
    const ok = await rfbControlManager.sendMouse(vm.id, '127.0.0.1', target.vncPort, {
      action: mouseAction,
      normX: typeof body.normX === 'number' ? body.normX : undefined,
      normY: typeof body.normY === 'number' ? body.normY : undefined,
      button: body.button === 'right' || body.button === 'middle' ? body.button : 'left',
      direction: body.direction === 'up' ? 'up' : 'down',
      ticks: typeof body.ticks === 'number' ? body.ticks : undefined,
    });
    return res.json({ success: ok });
  }

  if (inputType === 'key_combo' && Array.isArray(body.keysyms)) {
    const ok = await rfbControlManager.sendKeys(vm.id, '127.0.0.1', target.vncPort, {
      combo: body.keysyms.map((k: unknown) => Number(k)),
    });
    return res.json({ success: ok });
  }

  if (inputType === 'key_seq' && Array.isArray(body.keysyms)) {
    const ok = await rfbControlManager.sendKeys(vm.id, '127.0.0.1', target.vncPort, {
      sequence: body.keysyms.map((k: unknown) => Number(k)),
    });
    return res.json({ success: ok });
  }

  if (inputType === 'key' && Number.isFinite(Number(body.keysym))) {
    const ok = await rfbControlManager.sendKeys(vm.id, '127.0.0.1', target.vncPort, {
      single: {
        keysym: Number(body.keysym),
        down: typeof body.down === 'boolean' ? body.down : undefined,
      },
    });
    return res.json({ success: ok });
  }

  return res.status(400).json({ success: false, error: 'Unsupported vnc-input payload' });
});

/**
 * Real QMP VM Status Endpoint
 */
apiRouter.get('/vms/:id/qmp-status', async (req: Request, res: Response) => {
  const vm = requireOwnedVm(req, res, req.params.id);
  if (!vm) return;
  const status = await hypervisor.queryStatus(vm.id);
  return res.json({ success: !!status, status });
});

/**
 * Full Interactive Mouse, Keyboard Combo, Text & Legacy Key Injection via QMP
 */
apiRouter.post('/vms/:id/input', async (req: Request, res: Response) => {
  const ownedVm = requireOwnedVm(req, res, req.params.id);
  if (!ownedVm) return;
  const id = ownedVm.id;
  const body = req.body || {};
  const inputType = typeof body.type === 'string' ? body.type : undefined;

  if (inputType === 'mouse_move') {
    const normX = Number(body.normX);
    const normY = Number(body.normY);
    if (!Number.isFinite(normX) || !Number.isFinite(normY)) {
      return res.status(400).json({ success: false, error: 'Invalid normX/normY coordinates' });
    }
    const ok = await hypervisor.sendMouseInput(id, { action: 'move', normX, normY });
    return res.json({ success: ok });
  }

  if (inputType === 'mouse_click') {
    const normX = Number(body.normX);
    const normY = Number(body.normY);
    if (!Number.isFinite(normX) || !Number.isFinite(normY)) {
      return res.status(400).json({ success: false, error: 'Invalid normX/normY coordinates' });
    }
    const button = body.button === 'right' || body.button === 'middle' ? body.button : 'left';
    const doubleClick = Boolean(body.doubleClick);
    const ok = await hypervisor.sendMouseInput(id, {
      action: 'click',
      normX,
      normY,
      button,
      doubleClick,
    });
    return res.json({ success: ok });
  }

  if (inputType === 'mouse_down' || inputType === 'mouse_up') {
    const normX = typeof body.normX === 'number' ? body.normX : undefined;
    const normY = typeof body.normY === 'number' ? body.normY : undefined;
    const button = body.button === 'right' || body.button === 'middle' ? body.button : 'left';
    const ok = await hypervisor.sendMouseInput(id, {
      action: inputType === 'mouse_down' ? 'down' : 'up',
      normX,
      normY,
      button,
    });
    return res.json({ success: ok });
  }

  if (inputType === 'mouse_wheel') {
    const normX = typeof body.normX === 'number' ? body.normX : undefined;
    const normY = typeof body.normY === 'number' ? body.normY : undefined;
    const direction = body.direction === 'up' ? 'up' : 'down';
    const ok = await hypervisor.sendMouseInput(id, {
      action: 'wheel',
      normX,
      normY,
      direction,
    });
    return res.json({ success: ok });
  }

  if (inputType === 'key_combo') {
    if (!Array.isArray(body.keys) || body.keys.length === 0) {
      return res.status(400).json({ success: false, error: 'Missing keys array for key_combo' });
    }
    const ok = await hypervisor.sendKeyCombo(
      id,
      body.keys.map((k: unknown) => String(k))
    );
    return res.json({ success: ok });
  }

  if (inputType === 'text') {
    if (typeof body.text !== 'string' || body.text.length === 0) {
      return res.status(400).json({ success: false, error: 'Missing text parameter' });
    }
    const ok = await hypervisor.sendTextInput(id, body.text);
    return res.json({ success: ok });
  }

  const { key } = body;
  if (!key) {
    return res.status(400).json({ success: false, error: 'Missing key parameter' });
  }
  const ok = await hypervisor.sendInputKey(id, String(key));
  return res.json({ success: ok });
});

/**
 * File Upload Endpoint:
 * Mode 1: 'folder' -> Saves directly to user's directory (Desktop, Downloads, etc.)
 * Mode 2: 'install' -> Automatically executes/installs .exe (via Wine), .deb, or script
 */
apiRouter.post('/files/upload', upload.single('file'), async (req: Request, res: Response) => {
  try {
    if (!req.file) {
      return res.status(400).json({ success: false, error: 'Vui lòng chọn một tệp để tải lên.' });
    }

    const mode = (req.body.mode === 'install' ? 'install' : 'folder') as 'folder' | 'install';
    const targetDir = req.body.targetDir as string | undefined;
    const requestedVmId = typeof req.body.vmId === 'string' ? req.body.vmId.trim() : '';
    const scope = resolveScopedVmId(req, res, requestedVmId || undefined);
    if (!scope.resolved) {
      try {
        fs.unlinkSync(req.file.path);
      } catch {
        // ignore temp cleanup
      }
      return;
    }

    const result = await fileTransferService.handleUploadedFile({
      tempFilePath: req.file.path,
      originalFileName: req.file.originalname,
      targetDir,
      mode,
      vmId: scope.vmId,
    });

    return res.json({
      success: true,
      file: result,
      message: mode === 'install'
        ? `Đã tải lên và kích hoạt tự động cài đặt / chạy tệp ${result.fileName}!`
        : `Đã lưu tệp ${result.fileName} vào thư mục ${result.targetDir}!`,
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    serverLogger.error('FileTransfer', `Upload failed: ${msg}`);
    return res.status(500).json({ success: false, error: msg });
  }
});

/**
 * Directory Files Listing Endpoint
 */
apiRouter.get('/files/list', (req: Request, res: Response) => {
  try {
    const dir = req.query.dir as string | undefined;
    const requestedVmId = typeof req.query.vmId === 'string' ? req.query.vmId.trim() : '';
    const scope = resolveScopedVmId(req, res, requestedVmId || undefined);
    if (!scope.resolved) return;
    const result = fileTransferService.listFiles(dir, scope.vmId);
    return res.json({ success: true, ...result });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return res.status(500).json({ success: false, error: msg });
  }
});

/**
 * Software Icon Endpoint (.png extracted via icoutils or crisp .svg badge)
 */
apiRouter.get('/files/icon', (req: Request, res: Response) => {
  try {
    const file = typeof req.query.file === 'string' ? req.query.file.trim() : '';
    const requestedVmId = typeof req.query.vmId === 'string' ? req.query.vmId.trim() : '';
    if (!file) {
      return res.status(400).json({ success: false, error: 'Missing icon file name' });
    }
    const scope = resolveScopedVmId(req, res, requestedVmId || undefined);
    if (!scope.resolved) return;
    const resolved = fileTransferService.resolveIconPath(file, scope.vmId);
    if (!resolved) {
      return res.status(404).json({ success: false, error: 'Icon not found' });
    }
    if (resolved.endsWith('.svg')) {
      res.setHeader('Content-Type', 'image/svg+xml');
    } else if (resolved.endsWith('.png')) {
      res.setHeader('Content-Type', 'image/png');
    }
    res.setHeader('Cache-Control', 'public, max-age=3600');
    return res.sendFile(resolved);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return res.status(500).json({ success: false, error: msg });
  }
});

/**
 * File Execution Endpoint (.exe with Wine, .deb with apt, .sh with bash)
 */
apiRouter.post('/files/execute', async (req: Request, res: Response) => {
  try {
    const { filePath, vmId } = req.body || {};
    if (!filePath) {
      return res.status(400).json({ success: false, error: 'Thiếu đường dẫn tệp tin (filePath).' });
    }
    const requestedVmId = typeof vmId === 'string' ? vmId.trim() : '';
    const scope = resolveScopedVmId(req, res, requestedVmId || undefined);
    if (!scope.resolved) return;
    const result = await fileTransferService.executeFile(String(filePath), scope.vmId);
    return res.json({ ...result });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return res.status(500).json({ success: false, error: msg });
  }
});

/**
 * File Deletion Endpoint (Owner-only when VM scoped)
 */
apiRouter.delete('/files', (req: Request, res: Response) => {
  try {
    const filePath = req.query.path as string;
    const requestedVmId = typeof req.query.vmId === 'string' ? req.query.vmId.trim() : '';
    if (!filePath) {
      return res.status(400).json({ success: false, error: 'Thiếu đường dẫn tệp tin (path).' });
    }
    const scope = resolveScopedVmId(req, res, requestedVmId || undefined, { requireOwner: true });
    if (!scope.resolved) return;
    const ok = fileTransferService.deleteFile(filePath, scope.vmId);
    return res.json({ success: ok, message: 'Đã xóa tệp tin thành công.' });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return res.status(500).json({ success: false, error: msg });
  }
});

/**
 * App & Game Store Catalog Endpoint
 */
apiRouter.get('/apps', (req: Request, res: Response) => {
  try {
    const requestedVmId = typeof req.query.vmId === 'string' ? req.query.vmId.trim() : '';
    const scope = resolveScopedVmId(req, res, requestedVmId || undefined);
    if (!scope.resolved) return;
    const catalog = appStoreService.getCatalog(scope.vmId);
    return res.json({ success: true, catalog });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return res.status(500).json({ success: false, error: msg });
  }
});

/**
 * App Installation Endpoint (explicit user trigger required)
 */
apiRouter.post('/apps/:appId/install', async (req: Request, res: Response) => {
  try {
    const { appId } = req.params;
    const requestedVmId =
      typeof req.query.vmId === 'string'
        ? req.query.vmId.trim()
        : typeof req.body?.vmId === 'string'
        ? req.body.vmId.trim()
        : '';
    const scope = resolveScopedVmId(req, res, requestedVmId || undefined);
    if (!scope.resolved) return;
    const result = await appStoreService.installApp(appId, scope.vmId);
    return res.json({ ...result });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return res.status(500).json({ success: false, error: msg });
  }
});

/**
 * App Launch Endpoint
 */
apiRouter.post('/apps/:appId/launch', (req: Request, res: Response) => {
  try {
    const { appId } = req.params;
    const requestedVmId =
      typeof req.query.vmId === 'string'
        ? req.query.vmId.trim()
        : typeof req.body?.vmId === 'string'
        ? req.body.vmId.trim()
        : '';
    const scope = resolveScopedVmId(req, res, requestedVmId || undefined);
    if (!scope.resolved) return;
    const result = appStoreService.launchApp(appId, scope.vmId);
    return res.json({ ...result });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return res.status(500).json({ success: false, error: msg });
  }
});

/**
 * App Uninstall Endpoint
 */
apiRouter.post('/apps/:appId/uninstall', (req: Request, res: Response) => {
  try {
    const { appId } = req.params;
    const requestedVmId =
      typeof req.query.vmId === 'string'
        ? req.query.vmId.trim()
        : typeof req.body?.vmId === 'string'
        ? req.body.vmId.trim()
        : '';
    const scope = resolveScopedVmId(req, res, requestedVmId || undefined, { requireOwner: true });
    if (!scope.resolved) return;
    const result = appStoreService.uninstallApp(appId, scope.vmId);
    return res.json({ ...result });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return res.status(500).json({ success: false, error: msg });
  }
});


