import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawn, spawnSync, ChildProcess } from 'node:child_process';
import { serverLogger } from './logger';
import { vmAudioService } from './audioService';
import { rfbControlManager } from './rfbControl';

export interface VncDesktopStatus {
  available: boolean;
  running: boolean;
  vmId: string;
  host: string;
  port: number;
  display: string;
  homeDir: string;
  desktop: string;
  binary: string | null;
  error?: string;
}

export interface VncDesktopSlot {
  vmId: string;
  displayNum: number;
  display: string;
  port: number;
  homeDir: string;
  xServerProc: ChildProcess | null;
  wmProc: ChildProcess | null;
  desktopConfigured: boolean;
}

const DEFAULT_VNC_DISPLAY = ':1';
const DEFAULT_VNC_PORT = 5901;
const MIN_DISPLAY_NUM = 1;
const MAX_DISPLAY_NUM = 64;

export class VncDesktopService {
  private slots: Map<string, VncDesktopSlot> = new Map();
  private startingPromises: Map<string, Promise<VncDesktopStatus>> = new Map();
  private allocQueue: Promise<unknown> = Promise.resolve();
  private binaryPath: string | null = null;
  private wrapperConfigured = false;

  constructor() {
    this.binaryPath = this.detectVncServerBinary();
  }

  public detectVncServerBinary(): string | null {
    const candidates = ['/usr/bin/Xtigervnc', '/usr/bin/Xvnc', '/usr/local/bin/Xvnc'];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
    return null;
  }

  public getHomeDirForVm(vmId = 'vm-moon-win-01'): string {
    const safeId = vmAudioService.sanitizeVmId(vmId);
    return path.resolve(process.cwd(), 'data/homes', safeId);
  }

  public getVncSlot(vmId: string): VncDesktopSlot | undefined {
    return this.slots.get(vmId);
  }

  public async isPortOpen(port = DEFAULT_VNC_PORT, host = '127.0.0.1', timeoutMs = 400): Promise<boolean> {
    return new Promise((resolve) => {
      const sock = new net.Socket();
      let settled = false;
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        sock.destroy();
        resolve(ok);
      };
      sock.setTimeout(timeoutMs);
      sock.once('connect', () => done(true));
      sock.once('timeout', () => done(false));
      sock.once('error', () => done(false));
      sock.connect(port, host);
    });
  }

  private getDisplayOwnerFile(displayNum: number): string {
    return `/tmp/moon-vnc-display-${displayNum}.owner`;
  }

  private readDisplayOwner(displayNum: number): string | null {
    try {
      const file = this.getDisplayOwnerFile(displayNum);
      if (!fs.existsSync(file)) return null;
      return fs.readFileSync(file, 'utf8').trim() || null;
    } catch {
      return null;
    }
  }

  private writeDisplayOwner(displayNum: number, vmId: string): void {
    try {
      fs.writeFileSync(this.getDisplayOwnerFile(displayNum), `${vmId}\n`, 'utf8');
    } catch {
      // non-fatal
    }
  }

  private removeDisplayOwner(displayNum: number, expectedVmId?: string): void {
    try {
      const file = this.getDisplayOwnerFile(displayNum);
      if (!fs.existsSync(file)) return;
      if (expectedVmId) {
        const cur = this.readDisplayOwner(displayNum);
        if (cur && cur !== expectedVmId) return;
      }
      fs.unlinkSync(file);
    } catch {
      // ignore
    }
  }

  private cleanStaleXLock(displayNum: number): void {
    const lockFile = `/tmp/.X${displayNum}-lock`;
    const sockFile = `/tmp/.X11-unix/X${displayNum}`;
    try {
      if (fs.existsSync(lockFile)) {
        const pidStr = fs.readFileSync(lockFile, 'utf8').trim();
        const pid = Number(pidStr);
        let alive = false;
        if (Number.isInteger(pid) && pid > 0) {
          try {
            process.kill(pid, 0);
            alive = true;
          } catch {
            alive = false;
          }
        }
        if (!alive) {
          fs.unlinkSync(lockFile);
          if (fs.existsSync(sockFile)) {
            fs.unlinkSync(sockFile);
          }
        }
      }
    } catch {
      // ignore stale lock cleanup warnings
    }
  }

  private ensureChromiumWrapper(): void {
    const sysTermDesktop = '/usr/share/applications/xfce4-terminal.desktop';
    const sysTermNeedsPatch =
      fs.existsSync(sysTermDesktop) &&
      /^Exec=xfce4-terminal(?:\s|$)/m.test(fs.readFileSync(sysTermDesktop, 'utf8'));
    const sysChromiumDesktop = '/usr/share/applications/chromium.desktop';
    const sysChromiumNeedsPatch =
      fs.existsSync(sysChromiumDesktop) &&
      /^Exec=\/usr\/bin\/chromium(?:\s|$)/m.test(fs.readFileSync(sysChromiumDesktop, 'utf8'));
    const needsChromium =
      fs.existsSync('/usr/bin/chromium') &&
      (!fs.existsSync('/usr/local/bin/chromium-desktop') || sysChromiumNeedsPatch);
    const needsWine =
      (fs.existsSync('/usr/bin/wine') || fs.existsSync('/usr/bin/wine64')) &&
      !fs.existsSync('/usr/local/bin/wine-launcher');
    const moonTermPath = '/usr/local/bin/moon-terminal';
    const moonTermNeedsUpdate =
      !fs.existsSync(moonTermPath) ||
      !fs.readFileSync(moonTermPath, 'utf8').includes('exec /usr/bin/xfce4-terminal');
    const needsTerm =
      moonTermNeedsUpdate ||
      !fs.existsSync('/usr/share/xfce4/helpers/moon-terminal.desktop') ||
      sysTermNeedsPatch;
    if (this.wrapperConfigured && !needsChromium && !needsWine && !needsTerm) return;
    this.wrapperConfigured = true;
    try {
      fs.writeFileSync(
        moonTermPath,
        `#!/bin/sh
unset SESSION_MANAGER
if [ -x /usr/bin/xfce4-terminal ]; then
  exec /usr/bin/xfce4-terminal --disable-server "$@"
fi
if [ -x /usr/bin/xterm ]; then
  exec /usr/bin/xterm "$@"
fi
exit 1
`,
        { mode: 0o755 }
      );

      if (fs.existsSync('/usr/share/xfce4/helpers')) {
        fs.writeFileSync(
          '/usr/share/xfce4/helpers/moon-terminal.desktop',
          `[Desktop Entry]
Version=1.0
Type=X-XFCE-Helper
Name=Moon Terminal
StartupNotify=false
Icon=utilities-terminal
X-XFCE-Binaries=moon-terminal;xfce4-terminal;xterm;
X-XFCE-Category=TerminalEmulator
X-XFCE-Commands=/usr/local/bin/moon-terminal;
X-XFCE-CommandsWithParameter=/usr/local/bin/moon-terminal -x %s;
`,
          'utf8'
        );
      }

      if (fs.existsSync(sysTermDesktop)) {
        const rawTerm = fs.readFileSync(sysTermDesktop, 'utf8');
        const patchedTerm = rawTerm
          .replace(/^Exec=xfce4-terminal(\s|$)/gm, 'Exec=/usr/local/bin/moon-terminal$1')
          .replace(/^StartupNotify=true/gm, 'StartupNotify=false');
        if (patchedTerm !== rawTerm) {
          fs.writeFileSync(sysTermDesktop, patchedTerm, 'utf8');
        }
      }

      const wrapperPath = '/usr/local/bin/chromium-desktop';
      if (fs.existsSync('/usr/bin/chromium')) {
        fs.writeFileSync(
          wrapperPath,
          `#!/bin/sh
EXTRA_AUDIO=""
if [ -z "$PULSE_SERVER" ] && ! pgrep -x pulseaudio >/dev/null 2>&1; then
  EXTRA_AUDIO="--alsa-output-device=default"
fi
exec /usr/bin/chromium --no-sandbox --disable-dev-shm-usage --no-first-run --test-type $EXTRA_AUDIO "$@"
`,
          { mode: 0o755 }
        );
      }

      if (fs.existsSync(sysChromiumDesktop) && fs.existsSync(wrapperPath)) {
        const raw = fs.readFileSync(sysChromiumDesktop, 'utf8');
        const patched = raw.replace(/^Exec=\/usr\/bin\/chromium/gm, 'Exec=/usr/local/bin/chromium-desktop');
        if (patched !== raw) {
          fs.writeFileSync(sysChromiumDesktop, patched, 'utf8');
        }
      }

      // Ensure D-Bus system bus + polkit + container-safe XFCE4 shutdown/restart utilities work seamlessly
      if (!fs.existsSync('/run/dbus')) {
        fs.mkdirSync('/run/dbus', { recursive: true });
      }
      try {
        spawnSync('pgrep', ['-x', 'dbus-daemon'], { stdio: 'ignore', timeout: 800 });
      } catch {
        // fallback check below
      }
      const hasDbus = spawnSync('sh', ['-c', 'pgrep -x dbus-daemon >/dev/null 2>&1 || dbus-daemon --system --fork'], {
        stdio: 'ignore',
        timeout: 1500,
      });
      void hasDbus;

      const polkitRulesDir = '/etc/polkit-1/rules.d';
      if (fs.existsSync('/etc/polkit-1')) {
        fs.mkdirSync(polkitRulesDir, { recursive: true, mode: 0o755 });
        fs.writeFileSync(
          path.join(polkitRulesDir, '50-moon-xfce-power.rules'),
          `polkit.addRule(function(action, subject) {
  if (
    action.id.indexOf("org.xfce.session.") === 0 ||
    action.id.indexOf("org.xfce.power.") === 0 ||
    action.id.indexOf("org.freedesktop.login1.") === 0 ||
    action.id.indexOf("org.freedesktop.upower.") === 0
  ) {
    return polkit.Result.YES;
  }
});
`,
          { mode: 0o644 }
        );
      }

      // Wrap xfsm-shutdown-helper when systemd is not PID 1 so Shutdown/Restart in XFCE4 never throws PID-1 errors
      const helperCandidates = [
        '/usr/lib/x86_64-linux-gnu/xfce4/session/xfsm-shutdown-helper',
        '/usr/lib/aarch64-linux-gnu/xfce4/session/xfsm-shutdown-helper',
        '/usr/lib/xfce4/session/xfsm-shutdown-helper',
      ];
      const helperPath = helperCandidates.find((p) => fs.existsSync(p));
      if (helperPath && !fs.existsSync('/run/systemd/system')) {
        const origHelperPath = `${helperPath}.orig`;
        const curContent = fs.readFileSync(helperPath);
        const alreadyWrapped = curContent.subarray(0, 128).toString('utf8').includes('MOON-XFCE-POWER-HELPER');
        if (!alreadyWrapped) {
          if (!fs.existsSync(origHelperPath)) {
            fs.renameSync(helperPath, origHelperPath);
          }
          fs.writeFileSync(
            helperPath,
            `#!/bin/sh
# MOON-XFCE-POWER-HELPER: container-safe XFCE4 Shutdown/Restart/Suspend handler
case "$1" in
  --shutdown|--halt)
    pkill -TERM -f "xfce4-session" >/dev/null 2>&1 || true
    exit 0
    ;;
  --restart|--reboot)
    xfce4-panel --restart >/dev/null 2>&1 || true
    xfdesktop --reload >/dev/null 2>&1 || true
    exit 0
    ;;
  --suspend|--hibernate|--hybrid-sleep)
    exit 0
    ;;
  *)
    if [ -x "${origHelperPath}" ]; then
      exec "${origHelperPath}" "$@"
    fi
    exit 0
    ;;
esac
`,
            { mode: 0o755 }
          );
        }
      }
      // Ensure .exe / .msi files launch with Wine (Windows 10 mode, never Engrampa archive manager)
      const wineLauncherPath = '/usr/local/bin/wine-launcher';
      if (fs.existsSync('/usr/bin/wine') || fs.existsSync('/usr/bin/wine64')) {
        const wineBinPath = fs.existsSync('/usr/bin/wine') ? '/usr/bin/wine' : '/usr/bin/wine64';
        fs.writeFileSync(
          wineLauncherPath,
          `#!/bin/sh
TARGET="$1"
[ -z "$TARGET" ] && exit 1
shift
export WINEDLLOVERRIDES="\${WINEDLLOVERRIDES:-mscoree,mshtml,winemenubuilder.exe=}"
export WINEDEBUG="\${WINEDEBUG:--all}"
if [ -z "$WINEPREFIX" ]; then
  export WINEPREFIX="\${HOME}/.wine"
fi
mkdir -p "$WINEPREFIX"
if [ ! -f "$WINEPREFIX/.moon-win10-v1" ]; then
  TMP_REG=$(mktemp /tmp/moon-win10-XXXXXX.reg 2>/dev/null || echo "/tmp/moon-win10-$$.reg")
  cat <<'REG' > "$TMP_REG"
Windows Registry Editor Version 5.00

[HKEY_CURRENT_USER\\Software\\Wine]
"Version"="win10"

[HKEY_LOCAL_MACHINE\\Software\\Microsoft\\Windows NT\\CurrentVersion]
"ProductName"="Windows 10 Pro"
"CurrentVersion"="10.0"
"CurrentBuild"="19045"
"CurrentBuildNumber"="19045"
"CSDVersion"=""
"CurrentMajorVersionNumber"=dword:0000000a
"CurrentMinorVersionNumber"=dword:00000000
REG
  DISPLAY="" ${wineBinPath} reg import "$TMP_REG" >/dev/null 2>&1 || true
  rm -f "$TMP_REG"
  touch "$WINEPREFIX/.moon-win10-v1" 2>/dev/null || true
fi
case "$TARGET" in
  *.msi|*.MSI)
    exec ${wineBinPath} msiexec /i "$TARGET" "$@"
    ;;
  *)
    exec ${wineBinPath} "$TARGET" "$@"
    ;;
esac
`,
          { mode: 0o755 }
        );

        const wineDesktopPath = '/usr/share/applications/wine-exe-runner.desktop';
        fs.writeFileSync(
          wineDesktopPath,
          `[Desktop Entry]
Type=Application
Name=Run Windows Application (Wine)
Comment=Launch Windows .exe or .msi software with Wine
Exec=/usr/local/bin/wine-launcher %f
Icon=wine
Terminal=false
NoDisplay=false
MimeType=application/x-ms-dos-executable;application/x-msi;application/vnd.microsoft.portable-executable;application/x-msdownload;
Categories=System;Utility;
`,
          'utf8'
        );

        const engrampaDesktop = '/usr/share/applications/engrampa.desktop';
        if (fs.existsSync(engrampaDesktop)) {
          const curEng = fs.readFileSync(engrampaDesktop, 'utf8');
          const cleanedEng = curEng
            .replace(/application\/x-ms-dos-executable;/g, '')
            .replace(/;application\/x-ms-dos-executable/g, '');
          if (cleanedEng !== curEng) {
            fs.writeFileSync(engrampaDesktop, cleanedEng, 'utf8');
          }
        }
        try {
          spawnSync('update-desktop-database', ['/usr/share/applications'], { stdio: 'ignore', timeout: 2500 });
        } catch {}
      }
    } catch (err) {
      serverLogger.warn('noVNC', `Desktop utility setup notice: ${err}`);
    }
  }

  private ensureXfwmNoCompositor(homeDir: string): void {
    try {
      const xfconfDir = path.join(homeDir, '.config', 'xfce4', 'xfconf', 'xfce-perchannel-xml');
      const xfwmXml = path.join(xfconfDir, 'xfwm4.xml');
      const content = `<?xml version="1.0" encoding="UTF-8"?>
<channel name="xfwm4" version="1.0">
  <property name="general" type="empty">
    <property name="use_compositing" type="bool" value="false"/>
    <property name="box_move" type="bool" value="true"/>
    <property name="box_resize" type="bool" value="true"/>
    <property name="frame_opacity" type="int" value="100"/>
    <property name="inactive_opacity" type="int" value="100"/>
    <property name="move_opacity" type="int" value="100"/>
    <property name="resize_opacity" type="int" value="100"/>
    <property name="show_dock_shadow" type="bool" value="false"/>
    <property name="show_frame_shadow" type="bool" value="false"/>
  </property>
</channel>
`;
      if (!fs.existsSync(xfwmXml) || !fs.readFileSync(xfwmXml, 'utf8').includes('box_move')) {
        fs.mkdirSync(xfconfDir, { recursive: true });
        fs.writeFileSync(xfwmXml, content, 'utf8');
      }
    } catch {
      // non-fatal
    }
  }

  public configureXfceDesktopEnvironment(
    homeDir: string,
    force = false
  ): { changedDesktop: boolean; changedPanel: boolean } {
    this.ensureChromiumWrapper();
    let changedDesktop = false;
    let changedPanel = false;

    try {
      fs.mkdirSync(homeDir, { recursive: true });

      const xfceConfigDir = path.join(homeDir, '.config', 'xfce4');
      const localHelpersDir = path.join(homeDir, '.local', 'share', 'xfce4', 'helpers');
      fs.mkdirSync(xfceConfigDir, { recursive: true });
      fs.mkdirSync(localHelpersDir, { recursive: true });

      const helperFile = path.join(localHelpersDir, 'moon-chromium.desktop');
      if (force || !fs.existsSync(helperFile)) {
        fs.writeFileSync(
          helperFile,
          `[Desktop Entry]
Version=1.0
Type=X-XFCE-Helper
Name=Chromium Web Browser
StartupNotify=false
Icon=chromium
X-XFCE-Binaries=chromium-desktop;chromium;
X-XFCE-Category=WebBrowser
X-XFCE-Commands=/usr/local/bin/chromium-desktop %s;
X-XFCE-CommandsWithParameter=/usr/local/bin/chromium-desktop %s;
`,
          'utf8'
        );
      }

      const helpersRc = path.join(xfceConfigDir, 'helpers.rc');
      const curHelpersRc = fs.existsSync(helpersRc) ? fs.readFileSync(helpersRc, 'utf8') : '';
      if (
        force ||
        !curHelpersRc ||
        !curHelpersRc.includes('TerminalEmulator=moon-terminal') ||
        !curHelpersRc.includes('FileManager=Thunar')
      ) {
        fs.writeFileSync(
          helpersRc,
          `WebBrowser=moon-chromium
FileManager=Thunar
TerminalEmulator=moon-terminal
`,
          'utf8'
        );
      }

      const xfconfDir = path.join(xfceConfigDir, 'xfconf', 'xfce-perchannel-xml');
      fs.mkdirSync(xfconfDir, { recursive: true });

      const xsettingsXmlPath = path.join(xfconfDir, 'xsettings.xml');
      const curXsettings = fs.existsSync(xsettingsXmlPath) ? fs.readFileSync(xsettingsXmlPath, 'utf8') : '';
      if (force || !curXsettings || !curXsettings.includes('CursorThemeName')) {
        fs.writeFileSync(
          xsettingsXmlPath,
          `<?xml version="1.0" encoding="UTF-8"?>
<channel name="xsettings" version="1.0">
  <property name="Net" type="empty">
    <property name="ThemeName" type="string" value="Adwaita-dark"/>
    <property name="IconThemeName" type="string" value="Tango"/>
    <property name="CursorThemeName" type="string" value="Adwaita"/>
    <property name="CursorThemeSize" type="int" value="24"/>
    <property name="EnableAnimations" type="bool" value="false"/>
  </property>
  <property name="Gtk" type="empty">
    <property name="ButtonImages" type="bool" value="true"/>
    <property name="MenuImages" type="bool" value="true"/>
    <property name="CursorThemeName" type="string" value="Adwaita"/>
    <property name="CursorThemeSize" type="int" value="24"/>
  </property>
</channel>
`,
          'utf8'
        );
      }

      // Disable xfce4-session saving & purge stale .cache/sessions so xfwm4 + xfdesktop ALWAYS launch cleanly
      const sessionXmlPath = path.join(xfconfDir, 'xfce4-session.xml');
      const curSessionXml = fs.existsSync(sessionXmlPath) ? fs.readFileSync(sessionXmlPath, 'utf8') : '';
      if (force || !curSessionXml || !curSessionXml.includes('SaveOnExit')) {
        fs.writeFileSync(
          sessionXmlPath,
          `<?xml version="1.0" encoding="UTF-8"?>
<channel name="xfce4-session" version="1.0">
  <property name="general" type="empty">
    <property name="SaveOnExit" type="bool" value="false"/>
    <property name="AutoSave" type="bool" value="false"/>
    <property name="PromptOnLogout" type="bool" value="false"/>
  </property>
</channel>
`,
          'utf8'
        );
      }
      const cacheSessionsDir = path.join(homeDir, '.cache', 'sessions');
      if (fs.existsSync(cacheSessionsDir)) {
        try {
          fs.rmSync(cacheSessionsDir, { recursive: true, force: true });
        } catch {}
      }

      // Classic XFCE4 Panel 1 (top bar) + Panel 2 (bottom dock) matching clean reference layout (no systray X11 selection race)
      const pulsePluginCandidates = [
        '/usr/lib/x86_64-linux-gnu/xfce4/panel/plugins/libpulseaudio-plugin.so',
        '/usr/lib/aarch64-linux-gnu/xfce4/panel/plugins/libpulseaudio-plugin.so',
        '/usr/lib/xfce4/panel/plugins/libpulseaudio-plugin.so',
      ];
      const hasPulsePlugin = pulsePluginCandidates.some((p) => fs.existsSync(p));
      const panelXmlPath = path.join(xfconfDir, 'xfce4-panel.xml');
      const curPanelXml = fs.existsSync(panelXmlPath) ? fs.readFileSync(panelXmlPath, 'utf8') : '';
      const panelDir = path.join(xfceConfigDir, 'panel');

      const ensurePanelLauncherFile = (pluginNum: number, desktopName: string): string => {
        const dir = path.join(panelDir, `launcher-${pluginNum}`);
        fs.mkdirSync(dir, { recursive: true });
        try {
          const existingFiles = fs.readdirSync(dir).filter((f) => f.endsWith('.desktop'));
          if (existingFiles.length > 0) {
            return existingFiles[0];
          }
        } catch {}
        const sysSrc = `/usr/share/applications/${desktopName}`;
        const destFile = path.join(dir, desktopName);
        if (fs.existsSync(sysSrc)) {
          fs.copyFileSync(sysSrc, destFile);
          fs.chmodSync(destFile, 0o644);
        }
        return desktopName;
      };

      const launcher17Missing =
        !fs.existsSync(path.join(panelDir, 'launcher-17')) ||
        fs.readdirSync(path.join(panelDir, 'launcher-17')).filter((f) => f.endsWith('.desktop')).length === 0;
      const launcher18Missing =
        !fs.existsSync(path.join(panelDir, 'launcher-18')) ||
        fs.readdirSync(path.join(panelDir, 'launcher-18')).filter((f) => f.endsWith('.desktop')).length === 0;
      const launcher19Missing =
        !fs.existsSync(path.join(panelDir, 'launcher-19')) ||
        fs.readdirSync(path.join(panelDir, 'launcher-19')).filter((f) => f.endsWith('.desktop')).length === 0;
      const launcher20Missing =
        fs.existsSync('/usr/share/applications/xfce4-appfinder.desktop') &&
        (!fs.existsSync(path.join(panelDir, 'launcher-20')) ||
          fs.readdirSync(path.join(panelDir, 'launcher-20')).filter((f) => f.endsWith('.desktop')).length === 0);

      const hasEmptyLauncherItems =
        !/plugin-17[\s\S]{0,220}\.desktop/.test(curPanelXml) ||
        !/plugin-18[\s\S]{0,220}\.desktop/.test(curPanelXml) ||
        !/plugin-19[\s\S]{0,220}\.desktop/.test(curPanelXml) ||
        (fs.existsSync('/usr/share/applications/xfce4-appfinder.desktop') &&
          !/plugin-20[\s\S]{0,220}\.desktop/.test(curPanelXml));

      if (
        force ||
        !curPanelXml ||
        !curPanelXml.includes('applicationsmenu') ||
        !curPanelXml.includes('panel-2') ||
        !curPanelXml.includes('actions') ||
        curPanelXml.includes('systray') ||
        (hasPulsePlugin && !curPanelXml.includes('pulseaudio')) ||
        launcher17Missing ||
        launcher18Missing ||
        launcher19Missing ||
        launcher20Missing ||
        hasEmptyLauncherItems
      ) {
        changedPanel = true;
        // Stop live xfce4-panel & xfconfd for this HOME before rewriting panel XML so neither flushes stale/empty state over disk
        try {
          const procEntries = fs.readdirSync('/proc');
          for (const name of procEntries) {
            if (!/^\d+$/.test(name)) continue;
            const pid = Number(name);
            if (pid === process.pid || pid <= 1) continue;
            try {
              const comm = fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim();
              if (comm !== 'xfce4-panel' && comm !== 'xfconfd') continue;
              const envRaw = fs.readFileSync(`/proc/${pid}/environ`, 'utf8');
              if (envRaw.includes(`HOME=${homeDir}`)) {
                process.kill(pid, 'SIGKILL');
              }
            } catch {}
          }
        } catch {}

        const launcher17Item = ensurePanelLauncherFile(17, 'xfce4-terminal-emulator.desktop');
        const launcher18Item = ensurePanelLauncherFile(18, 'xfce4-file-manager.desktop');
        const launcher19Item = ensurePanelLauncherFile(19, 'xfce4-web-browser.desktop');
        const launcher20Item = ensurePanelLauncherFile(20, 'xfce4-appfinder.desktop');

        const panel1PluginIds = hasPulsePlugin
          ? `        <value type="int" value="1"/>
        <value type="int" value="2"/>
        <value type="int" value="3"/>
        <value type="int" value="4"/>
        <value type="int" value="5"/>
        <value type="int" value="8"/>
        <value type="int" value="11"/>
        <value type="int" value="12"/>
        <value type="int" value="13"/>
        <value type="int" value="14"/>`
          : `        <value type="int" value="1"/>
        <value type="int" value="2"/>
        <value type="int" value="3"/>
        <value type="int" value="4"/>
        <value type="int" value="5"/>
        <value type="int" value="11"/>
        <value type="int" value="12"/>
        <value type="int" value="13"/>
        <value type="int" value="14"/>`;
        const pulseXml = hasPulsePlugin
          ? `\n    <property name="plugin-8" type="string" value="pulseaudio">\n      <property name="enable-keyboard-shortcuts" type="bool" value="true"/>\n      <property name="show-notifications" type="bool" value="false"/>\n    </property>`
          : '';
        fs.writeFileSync(
          panelXmlPath,
          `<?xml version="1.0" encoding="UTF-8"?>
<channel name="xfce4-panel" version="1.0">
  <property name="configver" type="int" value="2"/>
  <property name="panels" type="array">
    <value type="int" value="1"/>
    <value type="int" value="2"/>
    <property name="panel-1" type="empty">
      <property name="position" type="string" value="p=6;x=0;y=0"/>
      <property name="length" type="uint" value="100"/>
      <property name="position-locked" type="bool" value="true"/>
      <property name="icon-size" type="uint" value="16"/>
      <property name="size" type="uint" value="26"/>
      <property name="plugin-ids" type="array">
${panel1PluginIds}
      </property>
    </property>
    <property name="panel-2" type="empty">
      <property name="autohide-behavior" type="uint" value="0"/>
      <property name="position" type="string" value="p=10;x=0;y=0"/>
      <property name="length" type="uint" value="1"/>
      <property name="position-locked" type="bool" value="true"/>
      <property name="size" type="uint" value="44"/>
      <property name="plugin-ids" type="array">
        <value type="int" value="15"/>
        <value type="int" value="16"/>
        <value type="int" value="17"/>
        <value type="int" value="18"/>
        <value type="int" value="19"/>
        <value type="int" value="20"/>
        <value type="int" value="21"/>
        <value type="int" value="22"/>
      </property>
    </property>
  </property>
  <property name="plugins" type="empty">
    <property name="plugin-1" type="string" value="applicationsmenu"/>
    <property name="plugin-2" type="string" value="tasklist">
      <property name="grouping" type="uint" value="1"/>
    </property>
    <property name="plugin-3" type="string" value="separator">
      <property name="expand" type="bool" value="true"/>
      <property name="style" type="uint" value="0"/>
    </property>
    <property name="plugin-4" type="string" value="pager"/>
    <property name="plugin-5" type="string" value="separator">
      <property name="style" type="uint" value="0"/>
    </property>${pulseXml}
    <property name="plugin-11" type="string" value="separator">
      <property name="style" type="uint" value="0"/>
    </property>
    <property name="plugin-12" type="string" value="clock"/>
    <property name="plugin-13" type="string" value="separator">
      <property name="style" type="uint" value="0"/>
    </property>
    <property name="plugin-14" type="string" value="actions"/>
    <property name="plugin-15" type="string" value="showdesktop"/>
    <property name="plugin-16" type="string" value="separator"/>
    <property name="plugin-17" type="string" value="launcher">
      <property name="items" type="array">
        <value type="string" value="${launcher17Item}"/>
      </property>
    </property>
    <property name="plugin-18" type="string" value="launcher">
      <property name="items" type="array">
        <value type="string" value="${launcher18Item}"/>
      </property>
    </property>
    <property name="plugin-19" type="string" value="launcher">
      <property name="items" type="array">
        <value type="string" value="${launcher19Item}"/>
      </property>
    </property>
    <property name="plugin-20" type="string" value="launcher">
      <property name="items" type="array">
        <value type="string" value="${launcher20Item}"/>
      </property>
    </property>
    <property name="plugin-21" type="string" value="separator"/>
    <property name="plugin-22" type="string" value="directorymenu"/>
  </property>
</channel>
`,
          'utf8'
        );
      }

      const powerXmlPath = path.join(xfconfDir, 'xfce4-power-manager.xml');
      if (force || !fs.existsSync(powerXmlPath)) {
        fs.writeFileSync(
          powerXmlPath,
          `<?xml version="1.0" encoding="UTF-8"?>
<channel name="xfce4-power-manager" version="1.0">
  <property name="xfce4-power-manager" type="empty">
    <property name="dpms-enabled" type="bool" value="false"/>
    <property name="blank-on-ac" type="int" value="0"/>
    <property name="inactivity-on-ac" type="int" value="0"/>
    <property name="lock-screen-suspend-hibernate" type="bool" value="false"/>
  </property>
</channel>
`,
          'utf8'
        );
      }

      const shortcutsXmlPath = path.join(xfconfDir, 'xfce4-keyboard-shortcuts.xml');
      const curShortcutsXml = fs.existsSync(shortcutsXmlPath) ? fs.readFileSync(shortcutsXmlPath, 'utf8') : '';
      if (
        force ||
        !curShortcutsXml ||
        !curShortcutsXml.includes('&lt;Super&gt;r') ||
        !curShortcutsXml.includes('/usr/local/bin/moon-terminal')
      ) {
        fs.writeFileSync(
          shortcutsXmlPath,
          `<?xml version="1.0" encoding="UTF-8"?>
<channel name="xfce4-keyboard-shortcuts" version="1.0">
  <property name="commands" type="empty">
    <property name="custom" type="empty">
      <property name="override" type="bool" value="true"/>
      <property name="F2" type="string" value="xfce4-appfinder --collapsed"/>
      <property name="F3" type="string" value="xfce4-appfinder"/>
      <property name="F4" type="string" value="/usr/local/bin/moon-terminal"/>
      <property name="&lt;Alt&gt;F1" type="string" value="xfce4-popup-applicationsmenu"/>
      <property name="&lt;Alt&gt;F2" type="string" value="xfce4-appfinder --collapsed"/>
      <property name="&lt;Alt&gt;F3" type="string" value="xfce4-appfinder"/>
      <property name="Super_L" type="string" value="xfce4-popup-applicationsmenu"/>
      <property name="&lt;Super&gt;r" type="string" value="xfce4-appfinder --collapsed"/>
      <property name="&lt;Super&gt;e" type="string" value="thunar"/>
      <property name="&lt;Super&gt;t" type="string" value="/usr/local/bin/moon-terminal"/>
      <property name="&lt;Super&gt;b" type="string" value="/usr/local/bin/chromium-desktop"/>
      <property name="&lt;Primary&gt;&lt;Shift&gt;Escape" type="string" value="xfce4-taskmanager"/>
      <property name="&lt;Primary&gt;&lt;Alt&gt;t" type="string" value="/usr/local/bin/moon-terminal"/>
      <property name="&lt;Primary&gt;&lt;Alt&gt;b" type="string" value="/usr/local/bin/chromium-desktop"/>
      <property name="&lt;Primary&gt;&lt;Alt&gt;f" type="string" value="thunar"/>
      <property name="Print" type="string" value="xfce4-screenshooter"/>
    </property>
  </property>
</channel>
`,
          'utf8'
        );
      }

      for (const sub of ['Desktop', 'Downloads', 'Documents', '.icons', '.wine']) {
        fs.mkdirSync(path.join(homeDir, sub), { recursive: true });
      }

      const desktopDir = path.join(homeDir, 'Desktop');
      fs.mkdirSync(desktopDir, { recursive: true });

      const launchers: Array<{ file: string; name: string; exec: string; icon: string; comment: string; bin: string }> = [
        {
          file: 'chromium-browser.desktop',
          name: 'Chromium Browser',
          exec: '/usr/local/bin/chromium-desktop',
          icon: 'chromium',
          comment: 'Browse the web with Chromium (Audio supported)',
          bin: '/usr/bin/chromium',
        },
        {
          file: 'task-manager.desktop',
          name: 'Task Manager',
          exec: 'xfce4-taskmanager',
          icon: 'utilities-system-monitor',
          comment: 'View processes, CPU & memory (Ctrl+Shift+Esc)',
          bin: '/usr/bin/xfce4-taskmanager',
        },
        {
          file: 'app-finder.desktop',
          name: 'All Applications (F3)',
          exec: 'xfce4-appfinder',
          icon: 'system-search',
          comment: 'Search and run installed applications (F2 / F3)',
          bin: '/usr/bin/xfce4-appfinder',
        },
        {
          file: 'mousepad.desktop',
          name: 'Text Editor',
          exec: 'mousepad',
          icon: 'accessories-text-editor',
          comment: 'Edit code and configuration files',
          bin: '/usr/bin/mousepad',
        },
        {
          file: 'engrampa.desktop',
          name: 'Archive Manager',
          exec: 'engrampa',
          icon: 'accessories-archiver',
          comment: 'Extract and create ZIP, TAR, and 7z archives',
          bin: '/usr/bin/engrampa',
        },
        {
          file: 'galculator.desktop',
          name: 'Calculator',
          exec: 'galculator',
          icon: 'accessories-calculator',
          comment: 'Scientific and desktop calculator',
          bin: '/usr/bin/galculator',
        },
        {
          file: 'ristretto.desktop',
          name: 'Image Viewer',
          exec: 'ristretto',
          icon: 'multimedia-photo-viewer',
          comment: 'Open and inspect images',
          bin: '/usr/bin/ristretto',
        },
        {
          file: 'terminal.desktop',
          name: 'Terminal (F4)',
          exec: '/usr/local/bin/moon-terminal',
          icon: 'utilities-terminal',
          comment: 'Open command-line terminal',
          bin: '/usr/local/bin/moon-terminal',
        },
      ];

      // Keep desktop uncluttered with ONLY classic application icons (system settings & power live in Applications + top bar)
      let removedAnyExtraDesktop = false;
      for (const extraDesktop of ['settings-manager.desktop', 'audio-mixer.desktop', 'power-session.desktop']) {
        const extraPath = path.join(desktopDir, extraDesktop);
        if (fs.existsSync(extraPath)) {
          try {
            fs.unlinkSync(extraPath);
            removedAnyExtraDesktop = true;
          } catch {}
        }
      }

      for (const item of launchers) {
        if (!fs.existsSync(item.bin)) continue;
        const dest = path.join(desktopDir, item.file);
        const existing = fs.existsSync(dest) ? fs.readFileSync(dest, 'utf8') : '';
        if (force || !existing || (item.file === 'terminal.desktop' && !existing.includes('/usr/local/bin/moon-terminal'))) {
          changedDesktop = true;
          const notifyFlag = item.file === 'terminal.desktop' ? 'false' : 'true';
          fs.writeFileSync(
            dest,
            `[Desktop Entry]
Version=1.0
Type=Application
Name=${item.name}
Comment=${item.comment}
Exec=${item.exec}
Icon=${item.icon}
Terminal=false
StartupNotify=${notifyFlag}
`,
            { mode: 0o755 }
          );
        }
      }

      // Clear stale icon coordinate cache if icons were added or deleted so xfdesktop packs icons cleanly
      const desktopIconCacheDir = path.join(xfceConfigDir, 'desktop');
      if (fs.existsSync(desktopIconCacheDir)) {
        try {
          const rcFiles = fs.readdirSync(desktopIconCacheDir);
          const hasStaleLayout =
            force ||
            removedAnyExtraDesktop ||
            changedDesktop ||
            rcFiles.some((f) => {
              if (!f.endsWith('.rc')) return false;
              const raw = fs.readFileSync(path.join(desktopIconCacheDir, f), 'utf8');
              return (
                raw.includes('settings-manager.desktop') ||
                raw.includes('audio-mixer.desktop') ||
                raw.includes('power-session.desktop')
              );
            });
          if (hasStaleLayout) {
            fs.rmSync(desktopIconCacheDir, { recursive: true, force: true });
          }
        } catch {}
      }

      // Per-VM user MIME defaults so .exe / .msi always open with Wine
      const mimeAppsPath = path.join(homeDir, '.config', 'mimeapps.list');
      fs.writeFileSync(
        mimeAppsPath,
        `[Default Applications]
application/x-ms-dos-executable=wine-exe-runner.desktop
application/vnd.microsoft.portable-executable=wine-exe-runner.desktop
application/x-msdownload=wine-exe-runner.desktop
application/x-msi=wine-exe-runner.desktop
x-scheme-handler/http=moon-chromium.desktop
x-scheme-handler/https=moon-chromium.desktop
`,
        'utf8'
      );

      const desktopXmlPath = path.join(xfconfDir, 'xfce4-desktop.xml');
      const classicWallpaper = fs.existsSync('/usr/share/backgrounds/xfce/xfce-shapes.svg')
        ? '/usr/share/backgrounds/xfce/xfce-shapes.svg'
        : '/usr/share/backgrounds/xfce/xfce-teal.jpg';
      const curDesktopXml = fs.existsSync(desktopXmlPath) ? fs.readFileSync(desktopXmlPath, 'utf8') : '';
      if (force || !curDesktopXml || !curDesktopXml.includes(classicWallpaper) || !curDesktopXml.includes('workspace3')) {
        const makeWorkspaceXml = (idx: number) => `        <property name="workspace${idx}" type="empty">
          <property name="color-style" type="int" value="0"/>
          <property name="image-style" type="int" value="5"/>
          <property name="last-image" type="string" value="${classicWallpaper}"/>
        </property>`;
        const allWorkspacesXml = [0, 1, 2, 3].map(makeWorkspaceXml).join('\n');
        fs.writeFileSync(
          desktopXmlPath,
          `<?xml version="1.0" encoding="UTF-8"?>
<channel name="xfce4-desktop" version="1.0">
  <property name="backdrop" type="empty">
    <property name="single-workspace-mode" type="bool" value="true"/>
    <property name="single-workspace-number" type="int" value="0"/>
    <property name="screen0" type="empty">
      <property name="monitor0" type="empty">
        <property name="image-path" type="string" value="${classicWallpaper}"/>
        <property name="image-show" type="bool" value="true"/>
        <property name="last-image" type="string" value="${classicWallpaper}"/>
        <property name="last-single-image" type="string" value="${classicWallpaper}"/>
${allWorkspacesXml}
      </property>
      <property name="monitorVNC-0" type="empty">
        <property name="image-path" type="string" value="${classicWallpaper}"/>
        <property name="image-show" type="bool" value="true"/>
        <property name="last-image" type="string" value="${classicWallpaper}"/>
        <property name="last-single-image" type="string" value="${classicWallpaper}"/>
${allWorkspacesXml}
      </property>
    </property>
  </property>
  <property name="desktop-icons" type="empty">
    <property name="style" type="int" value="2"/>
    <property name="icon-size" type="uint" value="44"/>
    <property name="file-icons" type="empty">
      <property name="show-home" type="bool" value="true"/>
      <property name="show-filesystem" type="bool" value="true"/>
      <property name="show-trash" type="bool" value="false"/>
    </property>
  </property>
</channel>
`,
          'utf8'
        );
      }
    } catch (err) {
      serverLogger.warn('noVNC', `XFCE4 desktop app setup notice: ${err}`);
    }
    return { changedDesktop, changedPanel };
  }

  private isDisplayLockedByLiveProcess(displayNum: number): boolean {
    try {
      const lockFile = `/tmp/.X${displayNum}-lock`;
      if (!fs.existsSync(lockFile)) return false;
      const pid = Number(fs.readFileSync(lockFile, 'utf8').trim());
      if (!Number.isInteger(pid) || pid <= 0) return false;
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  private allocateDisplayForVm(vmId: string): Promise<VncDesktopSlot> {
    const run = this.allocQueue.then(async (): Promise<VncDesktopSlot> => {
      const existing = this.slots.get(vmId);
      if (existing) {
        return existing;
      }

      const usedDisplayNums = new Set<number>();
      for (const s of this.slots.values()) {
        usedDisplayNums.add(s.displayNum);
      }

      let chosenNum: number | null = null;
      for (let n = MIN_DISPLAY_NUM; n <= MAX_DISPLAY_NUM; n++) {
        if (usedDisplayNums.has(n)) continue;
        const port = 5900 + n;
        const owner = this.readDisplayOwner(n);
        const portOpen = await this.isPortOpen(port, '127.0.0.1', 200);
        if (portOpen) {
          if (owner === vmId) {
            chosenNum = n;
            break;
          }
          // Port is actively held by another VM or external process -> strictly skip so VMs never share desktops!
          continue;
        }
        if (owner && owner !== vmId && this.isDisplayLockedByLiveProcess(n)) {
          continue;
        }
        chosenNum = n;
        break;
      }

      if (chosenNum === null) {
        throw new Error('No free VNC displays remaining (displays :1..:64 exhausted).');
      }

      this.writeDisplayOwner(chosenNum, vmId);
      const homeDir = this.getHomeDirForVm(vmId);
      const slot: VncDesktopSlot = {
        vmId,
        displayNum: chosenNum,
        display: `:${chosenNum}`,
        port: 5900 + chosenNum,
        homeDir,
        xServerProc: null,
        wmProc: null,
        desktopConfigured: false,
      };
      this.slots.set(vmId, slot);
      return slot;
    });

    this.allocQueue = run.catch(() => undefined);
    return run;
  }

  public async ensureDebianVncDesktop(vmId = 'vm-moon-win-01'): Promise<VncDesktopStatus> {
    const inflight = this.startingPromises.get(vmId);
    if (inflight) {
      return inflight;
    }
    const promise = this.startInternal(vmId).finally(() => {
      this.startingPromises.delete(vmId);
    });
    this.startingPromises.set(vmId, promise);
    return promise;
  }

  private async startInternal(vmId: string): Promise<VncDesktopStatus> {
    this.binaryPath = this.detectVncServerBinary();
    const fallbackHome = this.getHomeDirForVm(vmId);

    if (!this.binaryPath) {
      return {
        available: false,
        running: false,
        vmId,
        host: '127.0.0.1',
        port: DEFAULT_VNC_PORT,
        display: DEFAULT_VNC_DISPLAY,
        homeDir: fallbackHome,
        desktop: 'XFCE4',
        binary: null,
        error: 'Xtigervnc/Xvnc binary is not installed in container.',
      };
    }

    let slot: VncDesktopSlot;
    try {
      slot = await this.allocateDisplayForVm(vmId);
    } catch (err) {
      return {
        available: true,
        running: false,
        vmId,
        host: '127.0.0.1',
        port: DEFAULT_VNC_PORT,
        display: DEFAULT_VNC_DISPLAY,
        homeDir: fallbackHome,
        desktop: 'XFCE4 (Xtigervnc)',
        binary: this.binaryPath,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    const alreadyUp = await this.isPortOpen(slot.port, '127.0.0.1', 350);
    const configResult = this.configureXfceDesktopEnvironment(slot.homeDir);
    slot.desktopConfigured = true;
    vmAudioService.ensureVmAudioSetup(vmId, slot.homeDir);

    if (alreadyUp) {
      this.writeDisplayOwner(slot.displayNum, vmId);
      this.ensureXfceSessionRunning(slot);
      if ((configResult.changedDesktop || configResult.changedPanel) && this.isXfceSessionLiveForHome(slot.homeDir)) {
        this.refreshLiveXfceDesktop(slot, {
          reloadDesktop: configResult.changedDesktop,
          restartPanel: configResult.changedPanel,
        });
      }
      return {
        available: true,
        running: true,
        vmId,
        host: '127.0.0.1',
        port: slot.port,
        display: slot.display,
        homeDir: slot.homeDir,
        desktop: `XFCE4 (Xtigervnc ${slot.display})`,
        binary: this.binaryPath,
      };
    }

    this.cleanStaleXLock(slot.displayNum);
    this.writeDisplayOwner(slot.displayNum, vmId);

    let logOut: number | null = null;
    try {
      const safeId = vmAudioService.sanitizeVmId(vmId);
      logOut = fs.openSync(`/tmp/xtigervnc-${safeId}.log`, 'a');
      const proc = spawn(
        this.binaryPath,
        [
          slot.display,
          '-localhost',
          'yes',
          '-rfbport',
          String(slot.port),
          '-SecurityTypes',
          'None',
          '-UseBlacklist=0',
          '-BlacklistThreshold=0',
          '-BlacklistTimeout=0',
          '-geometry',
          '1280x720',
          '-depth',
          '24',
          '-AlwaysShared',
          '-AcceptSetDesktopSize=1',
          '-CompareFB=1',
          '-FrameRate=24',
          '-ZlibLevel=4',
          '-deferglyphs',
          '16',
          '-desktop',
          `Moon Studio Debian 12 (${vmId})`,
        ],
        {
          env: {
            ...process.env,
            ...vmAudioService.getAudioEnv(vmId, slot.homeDir),
            HOME: slot.homeDir,
          },
          detached: true,
          stdio: ['ignore', logOut, logOut],
        }
      );
      proc.unref();
      slot.xServerProc = proc;

      proc.once('exit', (code) => {
        if (slot.xServerProc === proc) {
          slot.xServerProc = null;
        }
        serverLogger.warn('noVNC', `Xtigervnc ${slot.display} for VM ${vmId} exited with code ${code}`, vmId);
      });

      let portReady = false;
      for (let i = 0; i < 20; i++) {
        await new Promise((r) => setTimeout(r, 150));
        if (await this.isPortOpen(slot.port, '127.0.0.1', 300)) {
          portReady = true;
          break;
        }
      }

      if (!portReady) {
        return {
          available: true,
          running: false,
          vmId,
          host: '127.0.0.1',
          port: slot.port,
          display: slot.display,
          homeDir: slot.homeDir,
          desktop: `XFCE4 (Xtigervnc ${slot.display})`,
          binary: this.binaryPath,
          error: `Xtigervnc failed to bind 127.0.0.1:${slot.port} in time.`,
        };
      }

      if (fs.existsSync('/usr/bin/xsetroot')) {
        try {
          spawnSync('/usr/bin/xsetroot', ['-cursor_name', 'left_ptr', '-solid', '#0f172a'], {
            env: { ...process.env, DISPLAY: slot.display, HOME: slot.homeDir },
            timeout: 1000,
          });
        } catch {
          // ignore
        }
      }

      serverLogger.info(
        'noVNC',
        `Isolated TigerVNC desktop active for VM ${vmId} on 127.0.0.1:${slot.port} (${slot.display})`,
        vmId
      );
      this.ensureXfceSessionRunning(slot);
      await new Promise((r) => setTimeout(r, 900));

      return {
        available: true,
        running: true,
        vmId,
        host: '127.0.0.1',
        port: slot.port,
        display: slot.display,
        homeDir: slot.homeDir,
        desktop: `XFCE4 (Xtigervnc ${slot.display})`,
        binary: this.binaryPath,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      serverLogger.warn('noVNC', `Failed to start Xtigervnc for VM ${vmId}: ${msg}`, vmId);
      return {
        available: true,
        running: false,
        vmId,
        host: '127.0.0.1',
        port: slot.port,
        display: slot.display,
        homeDir: slot.homeDir,
        desktop: `XFCE4 (Xtigervnc ${slot.display})`,
        binary: this.binaryPath,
        error: msg,
      };
    } finally {
      if (logOut !== null) {
        try {
          fs.closeSync(logOut);
        } catch {}
      }
    }
  }

  private isXfceSessionLiveForHome(homeDir: string): boolean {
    try {
      const entries = fs.readdirSync('/proc');
      for (const name of entries) {
        if (!/^\d+$/.test(name)) continue;
        const pid = Number(name);
        if (pid === process.pid || pid <= 1) continue;
        try {
          const comm = fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim();
          if (comm !== 'xfce4-session' && comm !== 'xfce4-panel') continue;
          const envRaw = fs.readFileSync(`/proc/${pid}/environ`, 'utf8');
          if (envRaw.includes(`HOME=${homeDir}`)) {
            return true;
          }
        } catch {}
      }
    } catch {}
    return false;
  }

  private repairMissingXfceCoreApps(slot: VncDesktopSlot): void {
    try {
      let hasWm = false;
      let hasDesktop = false;
      let dbusAddr = '';
      let xdgRuntime = '';
      const entries = fs.readdirSync('/proc');
      for (const name of entries) {
        if (!/^\d+$/.test(name)) continue;
        const pid = Number(name);
        if (pid === process.pid || pid <= 1) continue;
        try {
          const comm = fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim();
          if (comm !== 'xfwm4' && comm !== 'xfdesktop' && comm !== 'xfce4-session') continue;
          const envRaw = fs.readFileSync(`/proc/${pid}/environ`, 'utf8');
          if (!envRaw.includes(`HOME=${slot.homeDir}`)) continue;
          if (comm === 'xfwm4') hasWm = true;
          if (comm === 'xfdesktop') hasDesktop = true;
          if (comm === 'xfce4-session') {
            for (const item of envRaw.split('\0')) {
              if (item.startsWith('DBUS_SESSION_BUS_ADDRESS=')) {
                dbusAddr = item.slice('DBUS_SESSION_BUS_ADDRESS='.length);
              } else if (item.startsWith('XDG_RUNTIME_DIR=')) {
                xdgRuntime = item.slice('XDG_RUNTIME_DIR='.length);
              }
            }
          }
        } catch {}
      }

      if (fs.existsSync('/usr/bin/xsetroot')) {
        try {
          spawnSync('/usr/bin/xsetroot', ['-cursor_name', 'left_ptr'], {
            env: { ...process.env, DISPLAY: slot.display, HOME: slot.homeDir },
            timeout: 800,
          });
        } catch {}
      }

      if (hasWm && hasDesktop) return;

      const safeId = vmAudioService.sanitizeVmId(slot.vmId);
      const audioEnv = vmAudioService.getAudioEnv(slot.vmId, slot.homeDir);
      let wmLog: number | null = null;
      try {
        wmLog = fs.openSync(`/tmp/xfce-vnc-${safeId}.log`, 'a');
        const repairEnv: NodeJS.ProcessEnv = {
          ...process.env,
          ...audioEnv,
          DISPLAY: slot.display,
          HOME: slot.homeDir,
          USER: process.env.USER || 'root',
          XDG_SESSION_TYPE: 'x11',
          XDG_CURRENT_DESKTOP: 'XFCE',
        };
        if (dbusAddr) repairEnv.DBUS_SESSION_BUS_ADDRESS = dbusAddr;
        if (xdgRuntime) repairEnv.XDG_RUNTIME_DIR = xdgRuntime;

        if (!hasWm && fs.existsSync('/usr/bin/xfwm4')) {
          this.ensureXfwmNoCompositor(slot.homeDir);
          const wm = spawn('/usr/bin/xfwm4', ['--display', slot.display], {
            env: repairEnv,
            detached: true,
            stdio: ['ignore', wmLog, wmLog],
          });
          wm.unref();
          serverLogger.info('noVNC', `Restored missing xfwm4 window manager for VM ${slot.vmId} on ${slot.display}`, slot.vmId);
        }

        if (!hasDesktop && fs.existsSync('/usr/bin/xfdesktop')) {
          const dt = spawn('/usr/bin/xfdesktop', ['--display', slot.display], {
            env: repairEnv,
            detached: true,
            stdio: ['ignore', wmLog, wmLog],
          });
          dt.unref();
          serverLogger.info('noVNC', `Restored missing xfdesktop icons & wallpaper for VM ${slot.vmId} on ${slot.display}`, slot.vmId);
        }
      } finally {
        if (wmLog !== null) {
          try {
            fs.closeSync(wmLog);
          } catch {}
        }
      }
    } catch {
      // non-fatal
    }
  }

  private refreshLiveXfceDesktop(
    slot: VncDesktopSlot,
    options: { reloadDesktop: boolean; restartPanel: boolean }
  ): void {
    try {
      let dbusAddr = '';
      let xdgRuntime = '';
      const entries = fs.readdirSync('/proc');
      for (const name of entries) {
        if (!/^\d+$/.test(name)) continue;
        const pid = Number(name);
        if (pid === process.pid || pid <= 1) continue;
        try {
          const comm = fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim();
          if (comm !== 'xfce4-session') continue;
          const envRaw = fs.readFileSync(`/proc/${pid}/environ`, 'utf8');
          if (!envRaw.includes(`HOME=${slot.homeDir}`)) continue;
          for (const item of envRaw.split('\0')) {
            if (item.startsWith('DBUS_SESSION_BUS_ADDRESS=')) {
              dbusAddr = item.slice('DBUS_SESSION_BUS_ADDRESS='.length);
            } else if (item.startsWith('XDG_RUNTIME_DIR=')) {
              xdgRuntime = item.slice('XDG_RUNTIME_DIR='.length);
            }
          }
          break;
        } catch {}
      }

      const refreshEnv: NodeJS.ProcessEnv = {
        ...process.env,
        DISPLAY: slot.display,
        HOME: slot.homeDir,
        USER: process.env.USER || 'root',
        XDG_SESSION_TYPE: 'x11',
        XDG_CURRENT_DESKTOP: 'XFCE',
      };
      if (dbusAddr) refreshEnv.DBUS_SESSION_BUS_ADDRESS = dbusAddr;
      if (xdgRuntime) refreshEnv.XDG_RUNTIME_DIR = xdgRuntime;

      if (options.restartPanel && fs.existsSync('/usr/bin/xfce4-panel')) {
        let panelAliveForHome = false;
        try {
          const procEntries = fs.readdirSync('/proc');
          for (const name of procEntries) {
            if (!/^\d+$/.test(name)) continue;
            const pid = Number(name);
            try {
              const comm = fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim();
              if (comm !== 'xfce4-panel') continue;
              const envRaw = fs.readFileSync(`/proc/${pid}/environ`, 'utf8');
              if (envRaw.includes(`HOME=${slot.homeDir}`)) {
                panelAliveForHome = true;
                break;
              }
            } catch {}
          }
        } catch {}
        const cmd = panelAliveForHome
          ? 'sleep 0.2 && /usr/bin/xfce4-panel --restart'
          : 'sleep 0.2 && /usr/bin/xfce4-panel --disable-wm-check';
        const p = spawn('/bin/sh', ['-c', cmd], {
          env: refreshEnv,
          detached: true,
          stdio: 'ignore',
        });
        p.unref();
      }

      if (options.reloadDesktop && fs.existsSync('/usr/bin/xfdesktop')) {
        const d = spawn('/bin/sh', ['-c', 'sleep 0.25 && /usr/bin/xfdesktop --reload'], {
          env: refreshEnv,
          detached: true,
          stdio: 'ignore',
        });
        d.unref();
      }
    } catch {
      // non-fatal
    }
  }

  private ensureXfceSessionRunning(slot: VncDesktopSlot): void {
    if (!slot.desktopConfigured) {
      this.configureXfceDesktopEnvironment(slot.homeDir);
      slot.desktopConfigured = true;
    }

    if (this.isXfceSessionLiveForHome(slot.homeDir)) {
      this.repairMissingXfceCoreApps(slot);
      return;
    }

    if (slot.wmProc && !slot.wmProc.killed && slot.wmProc.exitCode === null) {
      return;
    }

    // Purge any stale saved XFCE session cache before starting so xfwm4 + xfdesktop always boot
    const cacheSessionsDir = path.join(slot.homeDir, '.cache', 'sessions');
    if (fs.existsSync(cacheSessionsDir)) {
      try {
        fs.rmSync(cacheSessionsDir, { recursive: true, force: true });
      } catch {}
    }

    const startwm = fs.existsSync('/usr/bin/startxfce4') ? '/usr/bin/startxfce4' : null;
    if (!startwm) return;

    this.ensureXfwmNoCompositor(slot.homeDir);

    let wmLog: number | null = null;
    try {
      const safeId = vmAudioService.sanitizeVmId(slot.vmId);
      const audioEnv = vmAudioService.getAudioEnv(slot.vmId, slot.homeDir);
      wmLog = fs.openSync(`/tmp/xfce-vnc-${safeId}.log`, 'a');
      const xdgRuntimeDir = `/tmp/moon-xdg-${safeId}`;
      try {
        fs.mkdirSync(xdgRuntimeDir, { recursive: true, mode: 0o700 });
        fs.chmodSync(xdgRuntimeDir, 0o700);
      } catch {}
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        ...audioEnv,
        DISPLAY: slot.display,
        HOME: slot.homeDir,
        USER: process.env.USER || 'root',
        XDG_RUNTIME_DIR: xdgRuntimeDir,
        XDG_SESSION_TYPE: 'x11',
        XDG_CURRENT_DESKTOP: 'XFCE',
        DESKTOP_SESSION: 'xfce',
        WINEPREFIX: path.join(slot.homeDir, '.wine'),
        WINEDLLOVERRIDES: 'mscoree,mshtml,winemenubuilder.exe=',
      };
      delete env.DBUS_SESSION_BUS_ADDRESS;

      const launcher = fs.existsSync('/usr/bin/dbus-launch')
        ? spawn('/usr/bin/dbus-launch', ['--exit-with-session', startwm], {
            env,
            detached: true,
            stdio: ['ignore', wmLog, wmLog],
          })
        : spawn(startwm, [], {
            env,
            detached: true,
            stdio: ['ignore', wmLog, wmLog],
          });

      launcher.unref();
      slot.wmProc = launcher;
      launcher.once('exit', () => {
        if (slot.wmProc === launcher) {
          slot.wmProc = null;
        }
      });
      serverLogger.info('noVNC', `Started isolated XFCE4 desktop session for VM ${slot.vmId} on DISPLAY=${slot.display}`, slot.vmId);
    } catch (err) {
      serverLogger.warn('noVNC', `XFCE4 launch notice for VM ${slot.vmId}: ${err}`, slot.vmId);
    } finally {
      if (wmLog !== null) {
        try {
          fs.closeSync(wmLog);
        } catch {}
      }
    }
  }

  public qualityToFfmpegQscale(qualityPct = 72): number {
    const q = Math.max(20, Math.min(98, Math.round(Number(qualityPct) || 72)));
    // ffmpeg mjpeg q:v runs 2 (best) .. 26 (smallest)
    return Math.max(2, Math.min(26, Math.round(2 + ((100 - q) / 80) * 22)));
  }

  public isFfmpegAvailable(): boolean {
    return fs.existsSync('/usr/bin/ffmpeg');
  }

  private buildFfmpegScaleArgs(maxWidth?: number): string[] {
    if (!maxWidth || !Number.isFinite(maxWidth)) return [];
    const clamped = Math.max(320, Math.min(1920, Math.round(maxWidth)));
    // Keep aspect ratio and ensure even height for JPEG encoders
    return ['-vf', `scale='min(iw,${clamped})':-2`];
  }

  public async captureX11Jpeg(
    display: string,
    options?: { quality?: number; maxWidth?: number }
  ): Promise<Buffer | null> {
    const qscale = this.qualityToFfmpegQscale(options?.quality ?? 75);
    const scaleArgs = this.buildFfmpegScaleArgs(options?.maxWidth);

    if (this.isFfmpegAvailable()) {
      const buf = await new Promise<Buffer | null>((resolve) => {
        const args = [
          '-loglevel',
          'error',
          '-f',
          'x11grab',
          '-draw_mouse',
          '1',
          '-i',
          display,
          ...scaleArgs,
          '-frames:v',
          '1',
          '-q:v',
          String(qscale),
          '-f',
          'image2pipe',
          '-vcodec',
          'mjpeg',
          'pipe:1',
        ];
        const proc = spawn('/usr/bin/ffmpeg', args, {
          env: { ...process.env, DISPLAY: display },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        const chunks: Buffer[] = [];
        let settled = false;
        const done = (out: Buffer | null) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(out);
        };
        const timer = setTimeout(() => {
          try {
            proc.kill('SIGKILL');
          } catch {}
          done(null);
        }, 4000);
        proc.stdout.on('data', (d: Buffer) => chunks.push(d));
        proc.on('error', () => done(null));
        proc.on('close', (code) => {
          if (code === 0 && chunks.length > 0) {
            done(Buffer.concat(chunks));
          } else {
            done(null);
          }
        });
      });
      if (buf && buf.length > 100) return buf;
    }

    if (fs.existsSync('/usr/bin/import')) {
      const qPct = Math.max(20, Math.min(98, Math.round(Number(options?.quality ?? 75))));
      return new Promise<Buffer | null>((resolve) => {
        const proc = spawn('/usr/bin/import', ['-display', display, '-window', 'root', '-quality', String(qPct), 'jpg:-'], {
          env: { ...process.env, DISPLAY: display },
          stdio: ['ignore', 'pipe', 'ignore'],
        });
        const chunks: Buffer[] = [];
        let settled = false;
        const done = (out: Buffer | null) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(out);
        };
        const timer = setTimeout(() => {
          try {
            proc.kill('SIGKILL');
          } catch {}
          done(null);
        }, 4000);
        proc.stdout.on('data', (d: Buffer) => chunks.push(d));
        proc.on('error', () => done(null));
        proc.on('close', (code) => {
          done(code === 0 && chunks.length > 0 ? Buffer.concat(chunks) : null);
        });
      });
    }

    return null;
  }

  public async convertPngToJpeg(
    pngBuffer: Buffer,
    options?: { quality?: number; maxWidth?: number }
  ): Promise<Buffer | null> {
    if (!pngBuffer || pngBuffer.length === 0) return null;
    const qscale = this.qualityToFfmpegQscale(options?.quality ?? 75);
    const scaleArgs = this.buildFfmpegScaleArgs(options?.maxWidth);

    if (this.isFfmpegAvailable()) {
      const buf = await new Promise<Buffer | null>((resolve) => {
        const args = [
          '-loglevel',
          'error',
          '-f',
          'image2pipe',
          '-vcodec',
          'png',
          '-i',
          'pipe:0',
          ...scaleArgs,
          '-frames:v',
          '1',
          '-q:v',
          String(qscale),
          '-f',
          'image2pipe',
          '-vcodec',
          'mjpeg',
          'pipe:1',
        ];
        const proc = spawn('/usr/bin/ffmpeg', args, { stdio: ['pipe', 'pipe', 'ignore'] });
        const chunks: Buffer[] = [];
        let settled = false;
        const done = (out: Buffer | null) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(out);
        };
        const timer = setTimeout(() => {
          try {
            proc.kill('SIGKILL');
          } catch {}
          done(null);
        }, 4000);
        proc.stdout.on('data', (d: Buffer) => chunks.push(d));
        proc.on('error', () => done(null));
        proc.on('close', (code) => {
          done(code === 0 && chunks.length > 0 ? Buffer.concat(chunks) : null);
        });
        proc.stdin.on('error', () => {});
        proc.stdin.end(pngBuffer);
      });
      if (buf && buf.length > 100) return buf;
    }

    if (fs.existsSync('/usr/bin/convert')) {
      const qPct = Math.max(20, Math.min(98, Math.round(Number(options?.quality ?? 75))));
      return new Promise<Buffer | null>((resolve) => {
        const proc = spawn('/usr/bin/convert', ['png:-', '-quality', String(qPct), 'jpg:-'], {
          stdio: ['pipe', 'pipe', 'ignore'],
        });
        const chunks: Buffer[] = [];
        let settled = false;
        const done = (out: Buffer | null) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(out);
        };
        const timer = setTimeout(() => {
          try {
            proc.kill('SIGKILL');
          } catch {}
          done(null);
        }, 4000);
        proc.stdout.on('data', (d: Buffer) => chunks.push(d));
        proc.on('error', () => done(null));
        proc.on('close', (code) => {
          done(code === 0 && chunks.length > 0 ? Buffer.concat(chunks) : null);
        });
        proc.stdin.on('error', () => {});
        proc.stdin.end(pngBuffer);
      });
    }

    return null;
  }

  public spawnX11MjpegStream(
    display: string,
    options?: { fps?: number; quality?: number; maxWidth?: number; boundary?: string }
  ): ChildProcess | null {
    if (!this.isFfmpegAvailable()) return null;
    const fps = Math.max(2, Math.min(25, Math.round(Number(options?.fps ?? 12))));
    const qscale = this.qualityToFfmpegQscale(options?.quality ?? 68);
    const scaleArgs = this.buildFfmpegScaleArgs(options?.maxWidth);
    const boundary = options?.boundary || 'moonframe';

    const args = [
      '-loglevel',
      'error',
      '-fflags',
      'nobuffer',
      '-f',
      'x11grab',
      '-framerate',
      String(fps),
      '-draw_mouse',
      '1',
      '-i',
      display,
      ...scaleArgs,
      '-flush_packets',
      '1',
      '-q:v',
      String(qscale),
      '-f',
      'mpjpeg',
      '-boundary_tag',
      boundary,
      'pipe:1',
    ];

    return spawn('/usr/bin/ffmpeg', args, {
      env: { ...process.env, DISPLAY: display },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  }

  public stopVncDesktopForVm(vmId: string): void {
    const slot = this.slots.get(vmId);
    this.slots.delete(vmId);
    rfbControlManager.closeVm(vmId);
    vmAudioService.stopVmAudio(vmId);

    const safeId = vmAudioService.sanitizeVmId(vmId);
    const homeDir = slot?.homeDir || this.getHomeDirForVm(vmId);

    // Gracefully stop any Wine daemon tied to this VM prefix so rundll32/wineserver never leaks CPU
    try {
      spawnSync('wineserver', ['-k'], {
        env: { ...process.env, HOME: homeDir, WINEPREFIX: path.join(homeDir, '.wine') },
        timeout: 800,
        stdio: 'ignore',
      });
    } catch {}

    if (slot) {
      if (slot.wmProc && !slot.wmProc.killed) {
        try {
          slot.wmProc.kill('SIGTERM');
        } catch {}
      }
      if (slot.xServerProc && !slot.xServerProc.killed) {
        try {
          slot.xServerProc.kill('SIGTERM');
        } catch {}
        const procRef = slot.xServerProc;
        setTimeout(() => {
          try {
            if (procRef.exitCode === null) procRef.kill('SIGKILL');
          } catch {}
        }, 400).unref();
      }
      this.removeDisplayOwner(slot.displayNum, vmId);
      setTimeout(() => this.cleanStaleXLock(slot.displayNum), 500).unref();
    }

    // Kill any leftover XFCE / wrapper / panel processes referencing this VM's homeDir or safeId
    try {
      const entries = fs.readdirSync('/proc');
      for (const name of entries) {
        if (!/^\d+$/.test(name)) continue;
        const pid = Number(name);
        if (pid === process.pid || pid <= 1) continue;
        try {
          const envRaw = fs.readFileSync(`/proc/${pid}/environ`, 'utf8');
          if (envRaw.includes(`HOME=${homeDir}`) || envRaw.includes(`moon-xdg-${safeId}`)) {
            process.kill(pid, 'SIGKILL');
          }
        } catch {}
      }
    } catch {}

    try {
      if (fs.existsSync(homeDir)) {
        fs.rmSync(homeDir, { recursive: true, force: true });
      }
      const xdgDir = `/tmp/moon-xdg-${safeId}`;
      if (fs.existsSync(xdgDir)) {
        fs.rmSync(xdgDir, { recursive: true, force: true });
      }
    } catch {
      // ignore cleanup failures
    }
  }

  public getStatusSync(vmId = 'vm-moon-win-01'): VncDesktopStatus {
    const slot = this.slots.get(vmId);
    if (!slot) {
      return {
        available: Boolean(this.binaryPath),
        running: false,
        vmId,
        host: '127.0.0.1',
        port: DEFAULT_VNC_PORT,
        display: DEFAULT_VNC_DISPLAY,
        homeDir: this.getHomeDirForVm(vmId),
        desktop: 'XFCE4 (Xtigervnc)',
        binary: this.binaryPath,
      };
    }
    return {
      available: Boolean(this.binaryPath),
      running: Boolean(slot.xServerProc && !slot.xServerProc.killed && slot.xServerProc.exitCode === null),
      vmId,
      host: '127.0.0.1',
      port: slot.port,
      display: slot.display,
      homeDir: slot.homeDir,
      desktop: `XFCE4 (Xtigervnc ${slot.display})`,
      binary: this.binaryPath,
    };
  }

  public shutdownAll(): void {
    for (const vmId of Array.from(this.slots.keys())) {
      this.stopVncDesktopForVm(vmId);
    }
    rfbControlManager.closeAll();
    vmAudioService.shutdownAll();
  }
}

export const vncDesktopService = new VncDesktopService();
