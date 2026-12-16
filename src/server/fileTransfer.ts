import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { serverLogger } from './logger';
import { vmAudioService } from './audioService';

export interface UploadedFileInfo {
  fileName: string;
  originalName: string;
  filePath: string;
  fileSize: number;
  fileSizeFormatted: string;
  targetDir: string;
  uploadedAt: string;
  isExecutable: boolean;
  fileType: string;
  vmId?: string;
  appName?: string;
  appIconUrl?: string | null;
  desktopShortcutPath?: string | null;
  autoExecuted?: boolean;
  executionResult?: {
    success: boolean;
    output: string;
    pid?: number;
    command?: string;
    appName?: string;
    appIconUrl?: string | null;
    desktopShortcutPath?: string | null;
  };
}

export interface FileItem {
  name: string;
  path: string;
  size: number;
  sizeFormatted: string;
  isDirectory: boolean;
  modifiedAt: string;
  extension: string;
  isExecutable: boolean;
  appName?: string;
  appIconUrl?: string | null;
}

export class FileTransferService {
  private hostHomeDirs = [
    '/home/Administrator',
    '/home/Administrator/Desktop',
    '/home/Administrator/Downloads',
    '/home/Administrator/Documents',
    '/home/Administrator/.icons',
    '/tmp',
  ];

  constructor() {
    this.ensureDefaultDirs();
  }

  public sanitizeVmId(vmId?: string): string {
    const cleaned = String(vmId || '').replace(/[^a-zA-Z0-9._-]/g, '');
    return cleaned || 'vm-moon-win-01';
  }

  public getBaseHomeForVm(vmId?: string): string {
    if (!vmId) {
      return '/home/Administrator';
    }
    return path.resolve(process.cwd(), 'data', 'homes', this.sanitizeVmId(vmId));
  }

  public getIconsDirForVm(vmId?: string): string {
    return path.join(this.getBaseHomeForVm(vmId), '.icons');
  }

  public ensureDefaultDirs(vmId?: string): void {
    const baseHome = this.getBaseHomeForVm(vmId);
    const dirs = vmId
      ? [
          baseHome,
          path.join(baseHome, 'Desktop'),
          path.join(baseHome, 'Downloads'),
          path.join(baseHome, 'Documents'),
          path.join(baseHome, '.icons'),
          path.join(baseHome, '.wine'),
        ]
      : this.hostHomeDirs;

    for (const dir of dirs) {
      if (!fs.existsSync(dir)) {
        try {
          fs.mkdirSync(dir, { recursive: true });
          if (!vmId && dir.startsWith('/home/Administrator')) {
            try {
              execFileSync('chown', ['-R', 'Administrator:Administrator', dir], { stdio: 'ignore' });
            } catch {
              // ignore
            }
          }
        } catch {
          // ignore
        }
      }
    }
  }

  public formatBytes(bytes: number): string {
    if (bytes === 0) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
  }

  /**
   * Discovers the active X11 DISPLAY for a specific VM (or host XRDP fallback).
   */
  public detectActiveDisplay(vmId?: string): string {
    if (vmId) {
      const safeId = this.sanitizeVmId(vmId);
      try {
        for (let n = 1; n <= 64; n++) {
          const ownerFile = `/tmp/moon-vnc-display-${n}.owner`;
          if (fs.existsSync(ownerFile)) {
            const owner = fs.readFileSync(ownerFile, 'utf8').trim();
            if (owner === vmId || owner === safeId) {
              return `:${n}`;
            }
          }
        }
      } catch {
        // ignore
      }
    }
    try {
      const output = execFileSync(
        'sh',
        ['-c', 'ps aux | grep -E "Xtigervnc|Xorg|Xvnc|xrdp" | grep -oE ":[0-9]+(\\.[0-9]+)?" | head -n 1'],
        { encoding: 'utf8' }
      ).trim();
      if (output) return output;
    } catch {
      // ignore
    }
    return ':1';
  }

  private isInsideAllowedBase(candidatePath: string, vmId?: string): boolean {
    const resolved = path.resolve(candidatePath);
    const baseHome = path.resolve(this.getBaseHomeForVm(vmId));
    return (
      resolved === baseHome ||
      resolved.startsWith(`${baseHome}${path.sep}`) ||
      (!vmId && (resolved === '/tmp' || resolved.startsWith('/tmp/')))
    );
  }

  /**
   * Resolves preset names ('Desktop', 'Downloads', 'Documents'), relative subpaths,
   * or absolute paths strictly inside the target VM's isolated home directory.
   */
  public resolveTargetDir(requestedDir?: string, vmId?: string): string {
    this.ensureDefaultDirs(vmId);
    const baseHome = this.getBaseHomeForVm(vmId);
    const defaultDir = path.join(baseHome, 'Desktop');
    if (!requestedDir || typeof requestedDir !== 'string') {
      return defaultDir;
    }

    const raw = requestedDir.trim();
    if (!raw || raw.includes('..') || raw.includes('\0')) {
      return defaultDir;
    }

    let candidate: string;
    if (raw === 'Desktop' || raw === '/Desktop') {
      candidate = path.join(baseHome, 'Desktop');
    } else if (raw === 'Downloads' || raw === '/Downloads') {
      candidate = path.join(baseHome, 'Downloads');
    } else if (raw === 'Documents' || raw === '/Documents') {
      candidate = path.join(baseHome, 'Documents');
    } else if (!path.isAbsolute(raw)) {
      candidate = path.resolve(baseHome, raw);
    } else {
      if (vmId && (raw === '/home/Administrator' || raw.startsWith('/home/Administrator/'))) {
        const rel = raw.slice('/home/Administrator'.length).replace(/^\/+/, '');
        candidate = rel ? path.resolve(baseHome, rel) : baseHome;
      } else {
        candidate = path.resolve(raw);
      }
    }

    if (!this.isInsideAllowedBase(candidate, vmId)) {
      return defaultDir;
    }

    if (!fs.existsSync(candidate)) {
      try {
        fs.mkdirSync(candidate, { recursive: true });
        if (baseHome === '/home/Administrator') {
          try {
            execFileSync('chown', ['-R', 'Administrator:Administrator', candidate], { stdio: 'ignore' });
          } catch {
            // ignore
          }
        }
      } catch {
        return defaultDir;
      }
    }

    return candidate;
  }

  private buildIconApiUrl(iconFileName: string, vmId?: string): string {
    const q = new URLSearchParams({ file: iconFileName });
    if (vmId) q.set('vmId', vmId);
    return `/api/v1/files/icon?${q.toString()}`;
  }

  public deriveAppTitle(fileName: string): string {
    const base = path.parse(fileName).name;
    const lower = base.toLowerCase();
    if (lower.includes('roblox')) return 'Roblox';
    if (lower.includes('vscode') || lower.includes('code')) return 'VS Code';
    return base.replace(/[_-]+/g, ' ').trim() || base || 'App';
  }

  private buildFallbackAppIconSvg(fileName: string, appTitle: string): string {
    const lower = fileName.toLowerCase();
    if (lower.includes('roblox')) {
      return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128"><rect width="128" height="128" rx="28" fill="#111216"/><g transform="rotate(-15 64 64)"><rect x="34" y="34" width="60" height="60" rx="9" fill="#E2231A"/><rect x="54" y="54" width="20" height="20" rx="3" fill="#111216"/></g></svg>`;
    }
    if (lower.includes('vscode') || lower.includes('code')) {
      return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128"><rect width="128" height="128" rx="28" fill="#0c192c"/><path d="M92 25L62 50L38 32L25 40L48 64L25 88L38 96L62 78L92 103L105 97V31L92 25Z" fill="#007acc"/><path d="M92 25V103L105 97V31L92 25Z" fill="#1f9cf0"/></svg>`;
    }
    const initials = (appTitle.replace(/[^a-zA-Z0-9]/g, '').slice(0, 2) || 'AP').toUpperCase();
    const isWin = lower.endsWith('.exe') || lower.endsWith('.msi');
    const bg = isWin ? '#1e3a8a' : '#0f766e';
    const accent = isWin ? '#38bdf8' : '#34d399';
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128"><rect width="128" height="128" rx="28" fill="${bg}"/><rect x="14" y="14" width="100" height="100" rx="22" fill="none" stroke="${accent}" stroke-width="4" opacity="0.5"/><text x="64" y="76" text-anchor="middle" fill="#ffffff" font-family="Arial,sans-serif" font-size="42" font-weight="800">${initials}</text></svg>`;
  }

  public ensureSoftwareIcon(
    filePath: string,
    vmId?: string
  ): { iconPath: string | null; iconFileName: string | null; iconApiUrl: string | null; appTitle: string } {
    const fileName = path.basename(filePath);
    const appTitle = this.deriveAppTitle(fileName);
    const safeSlug = path.parse(fileName).name.replace(/[^a-zA-Z0-9._-]/g, '_') || 'app';
    const iconsDir = this.getIconsDirForVm(vmId);
    const ext = path.extname(fileName).toLowerCase();

    try {
      fs.mkdirSync(iconsDir, { recursive: true });
    } catch {
      return { iconPath: null, iconFileName: null, iconApiUrl: null, appTitle };
    }

    // 1. Try real PE icon extraction via wrestool + icotool on .exe
    if (ext === '.exe' && fs.existsSync('/usr/bin/wrestool') && fs.existsSync('/usr/bin/icotool')) {
      const tmpExtractDir = fs.mkdtempSync(path.join(os.tmpdir(), 'moon-exe-icon-'));
      try {
        const icoBuf = execFileSync('wrestool', ['-x', '-t', '14', filePath], {
          maxBuffer: 8 * 1024 * 1024,
          timeout: 5000,
          stdio: ['ignore', 'pipe', 'ignore'],
        });
        if (icoBuf && icoBuf.length > 32) {
          const icoPath = path.join(tmpExtractDir, `${safeSlug}.ico`);
          fs.writeFileSync(icoPath, icoBuf);
          execFileSync('icotool', ['-x', '-o', tmpExtractDir, icoPath], {
            timeout: 5000,
            stdio: 'ignore',
          });
          const pngFiles = fs
            .readdirSync(tmpExtractDir)
            .filter((f) => f.toLowerCase().endsWith('.png'))
            .map((f) => ({ name: f, size: fs.statSync(path.join(tmpExtractDir, f)).size }))
            .sort((a, b) => b.size - a.size);
          if (pngFiles.length > 0) {
            const destFileName = `${safeSlug}.png`;
            const destPath = path.join(iconsDir, destFileName);
            fs.copyFileSync(path.join(tmpExtractDir, pngFiles[0].name), destPath);
            return {
              iconPath: destPath,
              iconFileName: destFileName,
              iconApiUrl: this.buildIconApiUrl(destFileName, vmId),
              appTitle,
            };
          }
        }
      } catch {
        // fallback cleanly to SVG
      } finally {
        try {
          fs.rmSync(tmpExtractDir, { recursive: true, force: true });
        } catch {
          // ignore
        }
      }
    }

    // 2. Fallback clean SVG software badge saved inside VM .icons directory
    const svgFileName = `${safeSlug}.svg`;
    const svgPath = path.join(iconsDir, svgFileName);
    try {
      if (!fs.existsSync(svgPath)) {
        fs.writeFileSync(svgPath, this.buildFallbackAppIconSvg(fileName, appTitle), 'utf8');
      }
      return {
        iconPath: svgPath,
        iconFileName: svgFileName,
        iconApiUrl: this.buildIconApiUrl(svgFileName, vmId),
        appTitle,
      };
    } catch {
      return { iconPath: null, iconFileName: null, iconApiUrl: null, appTitle };
    }
  }

  public resolveIconPath(iconFileName: string, vmId?: string): string | null {
    const clean = path.basename(String(iconFileName || ''));
    if (!clean || clean !== iconFileName || !/^[a-zA-Z0-9._-]+$/.test(clean)) {
      return null;
    }
    const iconsDir = path.resolve(this.getIconsDirForVm(vmId));
    const candidate = path.resolve(iconsDir, clean);
    if (!candidate.startsWith(`${iconsDir}${path.sep}`)) {
      return null;
    }
    if (!fs.existsSync(candidate)) {
      return null;
    }
    return candidate;
  }

  public async handleUploadedFile(options: {
    tempFilePath: string;
    originalFileName: string;
    targetDir?: string;
    mode: 'folder' | 'install';
    vmId?: string;
  }): Promise<UploadedFileInfo> {
    const { tempFilePath, originalFileName, mode, vmId } = options;
    const safeFileName =
      path.basename(String(originalFileName || 'upload.bin')).replace(/[\r\n\0\/\\]/g, '_') || 'upload.bin';

    const resolvedDir =
      mode === 'install'
        ? this.resolveTargetDir(options.targetDir || 'Downloads', vmId)
        : this.resolveTargetDir(options.targetDir || 'Desktop', vmId);

    const destPath = path.join(resolvedDir, safeFileName);
    fs.copyFileSync(tempFilePath, destPath);
    try {
      fs.unlinkSync(tempFilePath);
    } catch {
      // ignore temp cleanup errors
    }

    const ext = path.extname(safeFileName).toLowerCase();
    const isExecutable = ['.exe', '.msi', '.deb', '.sh', '.run', '.bin', '.appimage'].includes(ext);

    try {
      fs.chmodSync(destPath, isExecutable ? 0o755 : 0o644);
      if (!vmId && destPath.startsWith('/home/Administrator')) {
        try {
          execFileSync('chown', ['Administrator:Administrator', destPath], { stdio: 'ignore' });
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore chmod failures
    }

    const stat = fs.statSync(destPath);
    const info: UploadedFileInfo = {
      fileName: safeFileName,
      originalName: originalFileName,
      filePath: destPath,
      fileSize: stat.size,
      fileSizeFormatted: this.formatBytes(stat.size),
      targetDir: resolvedDir,
      uploadedAt: new Date().toISOString(),
      isExecutable,
      fileType: ext.replace('.', '') || 'file',
      vmId,
    };

    if (isExecutable) {
      const iconMeta = this.ensureSoftwareIcon(destPath, vmId);
      info.appName = iconMeta.appTitle;
      info.appIconUrl = iconMeta.iconApiUrl;
    }

    serverLogger.info(
      'FileTransfer',
      `File uploaded successfully (${vmId || 'host'}): ${safeFileName} (${info.fileSizeFormatted}) -> ${destPath}`
    );

    if (mode === 'install') {
      info.autoExecuted = true;
      const execResult = await this.executeFile(destPath, vmId);
      info.executionResult = execResult;
      if (execResult.appName) info.appName = execResult.appName;
      if (execResult.appIconUrl) info.appIconUrl = execResult.appIconUrl;
      if (execResult.desktopShortcutPath) info.desktopShortcutPath = execResult.desktopShortcutPath;
    }

    return info;
  }

  /**
   * Ensures a Wine prefix reports Windows 10 (Build 19045) instead of Wine's default Windows 7.
   * Uses both fast registry file patching and `wine reg import` (when Wine is installed),
   * gated by a `.moon-win10-v1` marker file so subsequent .exe launches have zero overhead.
   */
  public ensureWineWin10Prefix(
    winePrefix: string,
    baseHome?: string
  ): { configured: boolean; alreadyConfigured: boolean; win10Version: string } {
    const markerPath = path.join(winePrefix, '.moon-win10-v1');
    const userRegPath = path.join(winePrefix, 'user.reg');

    try {
      fs.mkdirSync(winePrefix, { recursive: true });
    } catch {
      return { configured: false, alreadyConfigured: false, win10Version: 'win10' };
    }

    if (fs.existsSync(markerPath)) {
      if (!fs.existsSync(userRegPath) || fs.readFileSync(userRegPath, 'utf8').includes('"Version"="win10"')) {
        return { configured: true, alreadyConfigured: true, win10Version: 'win10' };
      }
    }

    const wineBin = fs.existsSync('/usr/bin/wine')
      ? '/usr/bin/wine'
      : fs.existsSync('/usr/bin/wine64')
      ? '/usr/bin/wine64'
      : null;

    if (wineBin) {
      const regContent = [
        'Windows Registry Editor Version 5.00',
        '',
        '[HKEY_CURRENT_USER\\Software\\Wine]',
        '"Version"="win10"',
        '',
        '[HKEY_LOCAL_MACHINE\\Software\\Microsoft\\Windows NT\\CurrentVersion]',
        '"ProductName"="Windows 10 Pro"',
        '"CurrentVersion"="10.0"',
        '"CurrentBuild"="19045"',
        '"CurrentBuildNumber"="19045"',
        '"CSDVersion"=""',
        '"CurrentMajorVersionNumber"=dword:0000000a',
        '"CurrentMinorVersionNumber"=dword:00000000',
        '',
        '[HKEY_LOCAL_MACHINE\\System\\CurrentControlSet\\Control\\Windows]',
        '"CSDVersion"=dword:00000000',
        '',
      ].join('\r\n');

      const tmpReg = path.join(os.tmpdir(), `moon-win10-${process.pid}-${Date.now()}.reg`);
      const regEnv: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: baseHome || path.dirname(winePrefix),
        WINEPREFIX: winePrefix,
        WINEDLLOVERRIDES: 'mscoree,mshtml,winemenubuilder.exe=',
        WINEDEBUG: '-all',
      };
      delete regEnv.DISPLAY;

      try {
        fs.writeFileSync(tmpReg, regContent, 'utf8');
        if (!fs.existsSync(path.join(winePrefix, 'system.reg')) && fs.existsSync('/usr/bin/wineboot')) {
          try {
            execFileSync('/usr/bin/wineboot', ['--init'], { env: regEnv, timeout: 15000, stdio: 'ignore' });
          } catch {
            // proceed to reg import even if wineboot times out
          }
        }
        execFileSync(wineBin, ['reg', 'import', tmpReg], {
          env: regEnv,
          timeout: 12000,
          stdio: 'ignore',
        });
      } catch (err) {
        serverLogger.warn('FileTransfer', `Wine reg import win10 notice: ${err}`);
      } finally {
        try {
          if (fs.existsSync(tmpReg)) fs.unlinkSync(tmpReg);
        } catch {}
      }
    }

    // Also guarantee deterministic user.reg / system.reg markers even in environments without live Wine
    try {
      let userReg = fs.existsSync(userRegPath) ? fs.readFileSync(userRegPath, 'utf8') : 'WINE REGISTRY Version 2\n;; All keys relative to \\\\User\\\\S-1-5-21\n\n';
      if (!userReg.includes('[Software\\\\Wine]')) {
        userReg += '\n[Software\\\\Wine]\n"Version"="win10"\n';
      } else if (!userReg.includes('"Version"="win10"')) {
        userReg = userReg.replace(/"Version"="[^"]*"/g, '"Version"="win10"');
        if (!userReg.includes('"Version"="win10"')) {
          userReg = userReg.replace('[Software\\\\Wine]', '[Software\\\\Wine]\n"Version"="win10"');
        }
      }
      fs.writeFileSync(userRegPath, userReg, 'utf8');

      const systemRegPath = path.join(winePrefix, 'system.reg');
      if (fs.existsSync(systemRegPath)) {
        let sysReg = fs.readFileSync(systemRegPath, 'utf8');
        if (sysReg.includes('[Software\\\\Microsoft\\\\Windows NT\\\\CurrentVersion]')) {
          sysReg = sysReg
            .replace(/"ProductName"="[^"]*"/, '"ProductName"="Windows 10 Pro"')
            .replace(/"CurrentVersion"="[^"]*"/, '"CurrentVersion"="10.0"')
            .replace(/"CurrentBuild"="[^"]*"/, '"CurrentBuild"="19045"')
            .replace(/"CurrentBuildNumber"="[^"]*"/, '"CurrentBuildNumber"="19045"');
          fs.writeFileSync(systemRegPath, sysReg, 'utf8');
        }
      }

      fs.writeFileSync(markerPath, 'win10\n', 'utf8');
      return { configured: true, alreadyConfigured: false, win10Version: 'win10' };
    } catch {
      return { configured: false, alreadyConfigured: false, win10Version: 'win10' };
    }
  }

  public async executeFile(
    filePath: string,
    vmId?: string
  ): Promise<{
    success: boolean;
    output: string;
    pid?: number;
    command?: string;
    appName?: string;
    appIconUrl?: string | null;
    desktopShortcutPath?: string | null;
  }> {
    const resolvedPath = path.resolve(String(filePath || ''));
    if (!resolvedPath || !this.isInsideAllowedBase(resolvedPath, vmId)) {
      return {
        success: false,
        output: 'Từ chối thực thi: tệp tin nằm ngoài thư mục máy ảo được phép.',
      };
    }

    if (!fs.existsSync(resolvedPath)) {
      return { success: false, output: `File not found: ${resolvedPath}` };
    }

    filePath = resolvedPath;
    this.ensureDefaultDirs(vmId);
    const ext = path.extname(filePath).toLowerCase();
    const fileName = path.basename(filePath);
    const baseHome = this.getBaseHomeForVm(vmId);
    const display = this.detectActiveDisplay(vmId);
    const iconMeta = this.ensureSoftwareIcon(filePath, vmId);

    serverLogger.info(
      'FileTransfer',
      `Initiating execution for ${filePath} (Type: ${ext}, VM: ${vmId || 'host'}, DISPLAY: ${display})`
    );

    // 1. Windows Executable (.exe / .msi) -> Upgrade Wine prefix to Windows 10, create Desktop shortcut, run with Wine
    if (ext === '.exe' || ext === '.msi') {
      const winePrefix = path.join(baseHome, '.wine');
      this.ensureWineWin10Prefix(winePrefix, baseHome);

      const desktopDir = path.join(baseHome, 'Desktop');
      fs.mkdirSync(desktopDir, { recursive: true });
      const safeDesktopSlug = path.parse(fileName).name.replace(/[^a-zA-Z0-9._-]/g, '_') || 'app';
      const desktopShortcutPath = path.join(desktopDir, `${safeDesktopSlug}.desktop`);
      const isMsi = ext === '.msi';
      const isRobloxExe = fileName.toLowerCase().includes('roblox');
      const hasWineLauncher = fs.existsSync('/usr/local/bin/wine-launcher');
      const wineBin = fs.existsSync('/usr/bin/wine') ? 'wine' : 'wine64';
      const execLine = hasWineLauncher
        ? `env WINEPREFIX="${winePrefix}" WINEDLLOVERRIDES="mscoree,mshtml,winemenubuilder.exe=" /usr/local/bin/wine-launcher "${filePath}"`
        : isMsi
        ? `env WINEPREFIX="${winePrefix}" WINEDLLOVERRIDES="mscoree,mshtml,winemenubuilder.exe=" ${wineBin} msiexec /i "${filePath}"`
        : `env WINEPREFIX="${winePrefix}" WINEDLLOVERRIDES="mscoree,mshtml,winemenubuilder.exe=" ${wineBin} "${filePath}"`;

      const robloxNotice = isRobloxExe
        ? '\nLưu ý Roblox trên Linux/Wine: Đã chuyển Wine sang Windows 10 (Build 19045) để vượt lỗi Win 7/8.1, tuy nhiên chống gian lận Hyperion/Byfron của Roblox hiện chặn game 3D gốc chạy trong Wine Linux. Để chơi trực tiếp nên dùng trình duyệt Chromium (Cloud Gaming) hoặc máy ảo Windows 10 có KVM.'
        : '';

      try {
        const desktopEntry = [
          '[Desktop Entry]',
          'Version=1.0',
          'Type=Application',
          `Name=${iconMeta.appTitle}`,
          `Comment=Windows Application (${fileName}) via Wine (Windows 10)`,
          `Exec=${execLine}`,
          `Icon=${iconMeta.iconPath || 'wine'}`,
          'Terminal=false',
          'StartupNotify=true',
          '',
        ].join('\n');
        fs.writeFileSync(desktopShortcutPath, desktopEntry, { encoding: 'utf8', mode: 0o755 });
        if (baseHome === '/home/Administrator') {
          try {
            execFileSync('chown', ['Administrator:Administrator', desktopShortcutPath], { stdio: 'ignore' });
          } catch {
            // ignore
          }
        }
      } catch (err) {
        serverLogger.warn('FileTransfer', `Could not create desktop shortcut: ${err}`);
      }

      if (!fs.existsSync('/usr/bin/wine') && !fs.existsSync('/usr/bin/wine64')) {
        return {
          success: false,
          output: `Wine chưa được cài đặt trong container (đã cấu hình prefix Win 10 & tạo shortcut trên Desktop).${robloxNotice}`,
          command: execLine,
          appName: iconMeta.appTitle,
          appIconUrl: iconMeta.iconApiUrl,
          desktopShortcutPath: fs.existsSync(desktopShortcutPath) ? desktopShortcutPath : null,
        };
      }

      const wineArgs = isMsi ? ['msiexec', '/i', filePath] : [filePath];
      const audioEnv = vmId ? vmAudioService.getAudioEnv(vmId, baseHome) : { HOME: baseHome };
      const launchEnv: NodeJS.ProcessEnv = {
        ...process.env,
        ...audioEnv,
        DISPLAY: display,
        HOME: baseHome,
        WINEPREFIX: winePrefix,
        WINEDLLOVERRIDES: 'mscoree,mshtml,winemenubuilder.exe=',
        WINEDEBUG: '-all',
      };

      return new Promise((resolve) => {
        let settled = false;
        const child = spawn(wineBin, wineArgs, {
          env: launchEnv,
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });

        let stdout = '';
        let stderr = '';
        child.stdout?.on('data', (d) => {
          stdout += d.toString();
        });
        child.stderr?.on('data', (d) => {
          stderr += d.toString();
        });

        const releasePipes = () => {
          try {
            child.stdout?.removeAllListeners();
            child.stderr?.removeAllListeners();
            child.stdout?.destroy();
            child.stderr?.destroy();
          } catch {
            // ignore
          }
        };

        const finish = (resObj: {
          success: boolean;
          output: string;
          pid?: number;
          command?: string;
          appName?: string;
          appIconUrl?: string | null;
          desktopShortcutPath?: string | null;
        }) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          releasePipes();
          resolve(resObj);
        };

        child.on('error', (err) => {
          finish({
            success: false,
            output: `Lỗi khởi chạy Wine cho ${fileName}: ${err.message}${robloxNotice}`,
            pid: child.pid,
            command: execLine,
            appName: iconMeta.appTitle,
            appIconUrl: iconMeta.iconApiUrl,
            desktopShortcutPath,
          });
        });

        child.on('close', (code) => {
          const combined = (stdout + (stderr ? `\n${stderr}` : '')).trim();
          const hasShortcut = fs.existsSync(desktopShortcutPath);
          if (code === 0) {
            finish({
              success: true,
              output:
                (combined ||
                  `Đã cài đặt & khởi chạy ${iconMeta.appTitle} (${fileName}) qua Wine Windows 10 (shortcut trên Desktop).`) +
                robloxNotice,
              pid: child.pid,
              command: execLine,
              appName: iconMeta.appTitle,
              appIconUrl: iconMeta.iconApiUrl,
              desktopShortcutPath: hasShortcut ? desktopShortcutPath : null,
            });
          } else {
            finish({
              success: hasShortcut,
              output:
                (hasShortcut
                  ? `Đã tạo shortcut ${iconMeta.appTitle} trên Desktop và chạy Wine Windows 10 (mã thoát ${code}). ${combined.slice(0, 240)}`
                  : `Wine exited with code ${code}: ${combined.slice(0, 300)}`) + robloxNotice,
              pid: child.pid,
              command: execLine,
              appName: iconMeta.appTitle,
              appIconUrl: iconMeta.iconApiUrl,
              desktopShortcutPath: hasShortcut ? desktopShortcutPath : null,
            });
          }
        });

        child.unref();

        const timer = setTimeout(() => {
          finish({
            success: true,
            output: `Đã khởi chạy ${iconMeta.appTitle} (${fileName}) qua Wine (Windows 10) trên màn hình ${display} và tạo icon truy cập nhanh trên Desktop.${robloxNotice}`,
            pid: child.pid,
            command: execLine,
            appName: iconMeta.appTitle,
            appIconUrl: iconMeta.iconApiUrl,
            desktopShortcutPath: fs.existsSync(desktopShortcutPath) ? desktopShortcutPath : null,
          });
        }, 1600);
      });
    }

    // 2. Debian Package (.deb)
    if (ext === '.deb') {
      try {
        const stdout = execFileSync(
          'apt-get',
          ['install', '-y', '--no-install-recommends', filePath],
          { encoding: 'utf8', timeout: 60000, env: { ...process.env, DEBIAN_FRONTEND: 'noninteractive' } }
        );
        return {
          success: true,
          output: `Gói phần mềm ${fileName} đã được cài đặt thành công vào hệ thống!\n\n${stdout.slice(-500)}`,
          command: `apt-get install -y --no-install-recommends ${filePath}`,
          appName: iconMeta.appTitle,
          appIconUrl: iconMeta.iconApiUrl,
        };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          success: false,
          output: `Lỗi cài đặt .deb: ${msg}`,
          appName: iconMeta.appTitle,
          appIconUrl: iconMeta.iconApiUrl,
        };
      }
    }

    // 3. Linux Shell Script / AppImage (.sh / .run / .bin / .AppImage)
    if (ext === '.sh' || ext === '.run' || ext === '.bin' || ext === '.appimage') {
      try {
        fs.chmodSync(filePath, 0o755);
        const audioEnv = vmId ? vmAudioService.getAudioEnv(vmId, baseHome) : { HOME: baseHome };
        const child = spawn(ext === '.appimage' ? filePath : '/bin/bash', ext === '.appimage' ? [] : [filePath], {
          env: {
            ...process.env,
            ...audioEnv,
            DISPLAY: display,
            HOME: baseHome,
          },
          detached: true,
          stdio: 'ignore',
        });
        child.unref();
        return {
          success: true,
          output: `Tập lệnh / ứng dụng ${fileName} đã được cấp quyền thực thi (0755) và khởi chạy trên màn hình ${display}!`,
          pid: child.pid,
          command: filePath,
          appName: iconMeta.appTitle,
          appIconUrl: iconMeta.iconApiUrl,
        };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          success: false,
          output: `Lỗi chạy script: ${msg}`,
        };
      }
    }

    return {
      success: true,
      output: `Tệp tin ${fileName} đã được lưu thành công vào ${filePath}. (Loại tệp ${ext || 'file'} không yêu cầu thực thi tự động).`,
    };
  }

  public listFiles(targetDir?: string, vmId?: string): { dir: string; files: FileItem[] } {
    const dir = this.resolveTargetDir(targetDir, vmId);
    const files: FileItem[] = [];

    try {
      if (fs.existsSync(dir)) {
        const entries = fs.readdirSync(dir, { withFileTypes: true });
        for (const entry of entries) {
          if (entry.name === '.icons' || entry.name === '.wine') continue;
          try {
            const fullPath = path.join(dir, entry.name);
            const stat = fs.statSync(fullPath);
            const ext = path.extname(entry.name).toLowerCase();
            const isExe = ['.exe', '.msi', '.deb', '.sh', '.run', '.bin', '.appimage'].includes(ext);
            let appName: string | undefined;
            let appIconUrl: string | null | undefined;
            if (!entry.isDirectory() && (isExe || ext === '.desktop')) {
              const iconMeta = this.ensureSoftwareIcon(fullPath, vmId);
              appName = iconMeta.appTitle;
              appIconUrl = iconMeta.iconApiUrl;
            }

            files.push({
              name: entry.name,
              path: fullPath,
              size: stat.size,
              sizeFormatted: entry.isDirectory() ? '--' : this.formatBytes(stat.size),
              isDirectory: entry.isDirectory(),
              modifiedAt: stat.mtime.toISOString(),
              extension: ext.replace('.', ''),
              isExecutable: isExe,
              appName,
              appIconUrl,
            });
          } catch {
            // skip unreadable
          }
        }
      }
    } catch (err) {
      serverLogger.warn('FileTransfer', `Could not list directory ${dir}: ${err}`);
    }

    return { dir, files };
  }

  public deleteFile(filePath: string, vmId?: string): boolean {
    const normalized = path.resolve(filePath);
    if (!this.isInsideAllowedBase(normalized, vmId)) {
      throw new Error('Chỉ được phép xóa tệp trong thư mục máy ảo của bạn.');
    }

    if (fs.existsSync(normalized)) {
      const stat = fs.statSync(normalized);
      if (stat.isDirectory()) {
        fs.rmSync(normalized, { recursive: true, force: true });
      } else {
        fs.unlinkSync(normalized);
      }
      serverLogger.info('FileTransfer', `Deleted file: ${normalized}`);
      return true;
    }
    return false;
  }
}

export const fileTransferService = new FileTransferService();
