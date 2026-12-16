import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync, ChildProcess } from 'node:child_process';
import { serverLogger } from './logger';

export type AudioSubscriber = (pcmChunk: Buffer) => void;

interface VmAudioSession {
  vmId: string;
  safeId: string;
  fifoPath: string;
  homeDir: string;
  pulseRuntimeDir: string;
  pulseSocketPath: string;
  pulseConfigPath: string;
  pulseProc: ChildProcess | null;
  sampleRate: number;
  channels: number;
  subscribers: Set<AudioSubscriber>;
  readerProc: ChildProcess | null;
  keepAliveFd: number | null;
}

export class VmAudioService {
  private sessions: Map<string, VmAudioSession> = new Map();

  public sanitizeVmId(vmId: string): string {
    return String(vmId || 'default').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 64) || 'default';
  }

  public isPulseAudioAvailable(): boolean {
    const pulseAlsaPluginCandidates = [
      '/usr/lib/x86_64-linux-gnu/alsa-lib/libasound_module_pcm_pulse.so',
      '/usr/lib/aarch64-linux-gnu/alsa-lib/libasound_module_pcm_pulse.so',
      '/usr/lib/alsa-lib/libasound_module_pcm_pulse.so',
    ];
    return (
      fs.existsSync('/usr/bin/pulseaudio') &&
      fs.existsSync('/usr/bin/parec') &&
      pulseAlsaPluginCandidates.some((p) => fs.existsSync(p))
    );
  }

  public getAlsaConfigContent(fifoPath: string): string {
    if (this.isPulseAudioAvailable()) {
      return `# Moon Studio Per-VM Isolated PulseAudio-Backed ALSA Configuration
pcm.!default {
  type pulse
  fallback "sysdefault"
}

ctl.!default {
  type pulse
}
`;
    }

    return `# Moon Studio Per-VM Isolated ALSA Capture Configuration
pcm.!default {
  type plug
  slave {
    pcm "moonfile"
    format S16_LE
    rate 44100
    channels 2
  }
}

pcm.moonfile {
  type file
  slave.pcm "null"
  file "${fifoPath}"
  format "raw"
  truncate true
}

ctl.!default {
  type null
}
`;
  }

  public getPulseConfigContent(socketPath: string): string {
    return `# Moon Studio Per-VM Headless PulseAudio Sink Configuration
.nofail
load-module module-null-sink sink_name=moon_sink sink_properties=device.description="Moon_Studio_Virtual_Audio" rate=44100 channels=2 format=s16le
set-default-sink moon_sink
load-module module-native-protocol-unix auth-anonymous=1 socket="${socketPath}"
load-module module-always-sink
`;
  }

  public getAudioEnv(vmId: string, homeDir?: string): Record<string, string> {
    const resolvedHome = homeDir || path.resolve(process.cwd(), 'data/homes', this.sanitizeVmId(vmId));
    const session = this.ensureVmAudioSetup(vmId, resolvedHome);
    if (!this.isPulseAudioAvailable()) {
      return {
        HOME: session.homeDir,
      };
    }
    return {
      HOME: session.homeDir,
      PULSE_RUNTIME_PATH: session.pulseRuntimeDir,
      PULSE_SERVER: `unix:${session.pulseSocketPath}`,
      PULSE_LATENCY_MSEC: '30',
    };
  }

  public ensureVmAudioSetup(vmId: string, homeDir: string): VmAudioSession {
    const existing = this.sessions.get(vmId);
    if (existing) {
      if (existing.homeDir !== homeDir) {
        existing.homeDir = homeDir;
        this.writeAsoundrc(homeDir, existing.fifoPath);
      }
      if (this.isPulseAudioAvailable()) {
        this.startPulseDaemonIfNeeded(existing);
      }
      return existing;
    }

    const safeId = this.sanitizeVmId(vmId);
    const fifoPath = `/tmp/moon-audio-${safeId}.pcm`;
    const pulseRuntimeDir = `/tmp/moon-pulse-${safeId}`;
    const pulseSocketPath = path.join(pulseRuntimeDir, 'native');
    const pulseConfigPath = path.join(pulseRuntimeDir, 'moon-default.pa');

    try {
      fs.mkdirSync(homeDir, { recursive: true });
      fs.mkdirSync(pulseRuntimeDir, { recursive: true, mode: 0o700 });
      fs.chmodSync(pulseRuntimeDir, 0o700);
    } catch {
      // ignore
    }

    this.ensureFifo(fifoPath);
    this.writeAsoundrc(homeDir, fifoPath);

    try {
      fs.writeFileSync(pulseConfigPath, this.getPulseConfigContent(pulseSocketPath), 'utf8');
    } catch (err) {
      serverLogger.warn('Audio', `Failed writing PulseAudio config for ${vmId}: ${err}`);
    }

    const session: VmAudioSession = {
      vmId,
      safeId,
      fifoPath,
      homeDir,
      pulseRuntimeDir,
      pulseSocketPath,
      pulseConfigPath,
      pulseProc: null,
      sampleRate: 44100,
      channels: 2,
      subscribers: new Set(),
      readerProc: null,
      keepAliveFd: null,
    };

    this.sessions.set(vmId, session);
    if (this.isPulseAudioAvailable()) {
      this.startPulseDaemonIfNeeded(session);
    }
    return session;
  }

  private ensureFifo(fifoPath: string): void {
    try {
      if (fs.existsSync(fifoPath)) {
        const stat = fs.lstatSync(fifoPath);
        if (!stat.isFIFO()) {
          fs.unlinkSync(fifoPath);
        } else {
          return;
        }
      }
      spawnSync('mkfifo', ['-m', '0666', fifoPath], { stdio: 'ignore', timeout: 1000 });
    } catch (err) {
      serverLogger.warn('Audio', `Could not create audio FIFO ${fifoPath}: ${err}`);
    }
  }

  private writeAsoundrc(homeDir: string, fifoPath: string): void {
    try {
      const asoundrcPath = path.join(homeDir, '.asoundrc');
      fs.writeFileSync(asoundrcPath, this.getAlsaConfigContent(fifoPath), 'utf8');
    } catch (err) {
      serverLogger.warn('Audio', `Failed writing .asoundrc in ${homeDir}: ${err}`);
    }
  }

  private startPulseDaemonIfNeeded(session: VmAudioSession): void {
    if (!this.isPulseAudioAvailable()) return;
    if (session.pulseProc && !session.pulseProc.killed && session.pulseProc.exitCode === null) {
      return;
    }

    try {
      fs.mkdirSync(session.pulseRuntimeDir, { recursive: true, mode: 0o700 });
      fs.chmodSync(session.pulseRuntimeDir, 0o700);
      fs.writeFileSync(session.pulseConfigPath, this.getPulseConfigContent(session.pulseSocketPath), 'utf8');
      if (fs.existsSync(session.pulseSocketPath)) {
        // Test if existing socket is stale before launching a fresh isolated daemon
        const probe = spawnSync('pactl', ['info'], {
          env: {
            ...process.env,
            HOME: session.homeDir,
            PULSE_RUNTIME_PATH: session.pulseRuntimeDir,
            PULSE_SERVER: `unix:${session.pulseSocketPath}`,
          },
          timeout: 800,
          stdio: 'ignore',
        });
        if (probe.status === 0) {
          return;
        }
        try {
          fs.unlinkSync(session.pulseSocketPath);
        } catch {}
      }
    } catch {
      // ignore
    }

    let pulseLog: number | null = null;
    try {
      pulseLog = fs.openSync(`/tmp/moon-pulse-${session.safeId}.log`, 'a');
      const daemon = spawn(
        '/usr/bin/pulseaudio',
        [
          '--daemonize=no',
          '--exit-idle-time=-1',
          '--disallow-exit',
          '--disable-shm=yes',
          '--no-cpu-limit',
          '--log-level=warning',
          '-n',
          '-F',
          session.pulseConfigPath,
        ],
        {
          env: {
            ...process.env,
            HOME: session.homeDir,
            PULSE_RUNTIME_PATH: session.pulseRuntimeDir,
            XDG_RUNTIME_DIR: session.pulseRuntimeDir,
            DISPLAY: '',
          },
          detached: true,
          stdio: ['ignore', pulseLog, pulseLog],
        }
      );
      daemon.unref();
      session.pulseProc = daemon;
      daemon.once('exit', () => {
        if (session.pulseProc === daemon) {
          session.pulseProc = null;
        }
      });
    } catch (err) {
      serverLogger.warn('Audio', `Could not spawn PulseAudio for ${session.vmId}: ${err}`);
    } finally {
      if (pulseLog !== null) {
        try {
          fs.closeSync(pulseLog);
        } catch {}
      }
    }
  }

  private async waitForPulseReady(session: VmAudioSession, timeoutMs = 2000): Promise<boolean> {
    if (!this.isPulseAudioAvailable()) return false;
    this.startPulseDaemonIfNeeded(session);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (fs.existsSync(session.pulseSocketPath)) {
        const probe = spawnSync('pactl', ['info'], {
          env: {
            ...process.env,
            HOME: session.homeDir,
            PULSE_RUNTIME_PATH: session.pulseRuntimeDir,
            PULSE_SERVER: `unix:${session.pulseSocketPath}`,
          },
          timeout: 500,
          stdio: 'ignore',
        });
        if (probe.status === 0) {
          return true;
        }
      }
      await new Promise((r) => setTimeout(r, 75));
    }
    return false;
  }

  private buildChimePcmBuffer(): Buffer {
    const sampleRate = 44100;
    const totalSamples = Math.floor(sampleRate * 0.34);
    const pcm = Buffer.allocUnsafe(totalSamples * 4);
    const splitSample = Math.floor(totalSamples * 0.48);
    for (let i = 0; i < totalSamples; i++) {
      const freq = i < splitSample ? 587.33 : 880;
      const localProgress = i < splitSample ? i / splitSample : (i - splitSample) / (totalSamples - splitSample);
      const env = Math.sin(Math.PI * Math.min(1, Math.max(0, localProgress)));
      const val = Math.round(Math.sin((2 * Math.PI * freq * i) / sampleRate) * 0.28 * env * 32767);
      pcm.writeInt16LE(val, i * 4);
      pcm.writeInt16LE(val, i * 4 + 2);
    }
    return pcm;
  }

  private startReaderIfNeeded(session: VmAudioSession): void {
    if (session.readerProc && !session.readerProc.killed && session.readerProc.exitCode === null) {
      return;
    }

    if (this.isPulseAudioAvailable()) {
      this.startPulseDaemonIfNeeded(session);
      const launchParec = () => {
        if (!this.sessions.has(session.vmId) || session.subscribers.size === 0) return;
        if (session.readerProc && !session.readerProc.killed && session.readerProc.exitCode === null) return;

        const reader = spawn(
          '/usr/bin/parec',
          [
            '--raw',
            '--format=s16le',
            '--rate=44100',
            '--channels=2',
            '--latency-msec=30',
            '-d',
            'moon_sink.monitor',
          ],
          {
            env: {
              ...process.env,
              HOME: session.homeDir,
              PULSE_RUNTIME_PATH: session.pulseRuntimeDir,
              PULSE_SERVER: `unix:${session.pulseSocketPath}`,
            },
            stdio: ['ignore', 'pipe', 'ignore'],
          }
        );
        session.readerProc = reader;

        reader.stdout?.on('data', (chunk: Buffer) => {
          if (!chunk || chunk.length === 0) return;
          for (const sub of session.subscribers) {
            try {
              sub(chunk);
            } catch {
              // ignore subscriber error
            }
          }
        });

        reader.once('exit', () => {
          if (session.readerProc === reader) {
            session.readerProc = null;
          }
          if (session.subscribers.size > 0 && this.sessions.has(session.vmId)) {
            setTimeout(() => {
              if (session.subscribers.size > 0 && this.sessions.has(session.vmId)) {
                this.startReaderIfNeeded(session);
              }
            }, 300).unref();
          }
        });
      };

      if (fs.existsSync(session.pulseSocketPath)) {
        launchParec();
      } else {
        void this.waitForPulseReady(session, 2000).then((ready) => {
          if (ready) {
            launchParec();
          } else {
            this.startFifoReader(session);
          }
        });
      }
      return;
    }

    this.startFifoReader(session);
  }

  private startFifoReader(session: VmAudioSession): void {
    if (session.readerProc && !session.readerProc.killed && session.readerProc.exitCode === null) {
      return;
    }

    this.ensureFifo(session.fifoPath);

    try {
      if (session.keepAliveFd === null && fs.existsSync(session.fifoPath)) {
        session.keepAliveFd = fs.openSync(session.fifoPath, fs.constants.O_RDWR | fs.constants.O_NONBLOCK);
      }
    } catch {
      // ignore if FIFO open fails
    }

    if (!fs.existsSync(session.fifoPath)) return;

    const reader = spawn('cat', [session.fifoPath], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    session.readerProc = reader;

    reader.stdout?.on('data', (chunk: Buffer) => {
      if (!chunk || chunk.length === 0) return;
      for (const sub of session.subscribers) {
        try {
          sub(chunk);
        } catch {
          // ignore subscriber error
        }
      }
    });

    reader.once('exit', () => {
      if (session.readerProc === reader) {
        session.readerProc = null;
      }
      if (session.subscribers.size > 0) {
        setTimeout(() => {
          if (session.subscribers.size > 0 && this.sessions.has(session.vmId)) {
            this.startReaderIfNeeded(session);
          }
        }, 250).unref();
      }
    });
  }

  public subscribe(vmId: string, homeDir: string, listener: AudioSubscriber): () => void {
    const session = this.ensureVmAudioSetup(vmId, homeDir);
    session.subscribers.add(listener);
    this.startReaderIfNeeded(session);

    return () => {
      session.subscribers.delete(listener);
      if (session.subscribers.size === 0 && session.readerProc) {
        try {
          session.readerProc.kill('SIGTERM');
        } catch {
          // ignore
        }
        session.readerProc = null;
      }
    };
  }

  public isAudioPipelineAvailable(): boolean {
    return this.isPulseAudioAvailable() || fs.existsSync('/usr/share/alsa/alsa.conf') || fs.existsSync('/usr/bin/ffmpeg');
  }

  public async playVerificationChime(vmId: string, homeDir: string): Promise<{ success: boolean; message: string }> {
    const session = this.ensureVmAudioSetup(vmId, homeDir);
    const pulseReady = await this.waitForPulseReady(session, 2000);
    this.startReaderIfNeeded(session);

    const pcm = this.buildChimePcmBuffer();

    if (pulseReady && fs.existsSync('/usr/bin/paplay')) {
      // Give parec a short beat to attach to moon_sink.monitor
      await new Promise((r) => setTimeout(r, 140));
      const paplayRes = await new Promise<{ success: boolean; message: string }>((resolve) => {
        const proc = spawn(
          '/usr/bin/paplay',
          [
            '--raw',
            '--rate=44100',
            '--channels=2',
            '--format=s16le',
            '--stream-name=Moon Audio Verification',
            '-d',
            'moon_sink',
          ],
          {
            env: {
              ...process.env,
              ...this.getAudioEnv(vmId, session.homeDir),
            },
            stdio: ['pipe', 'ignore', 'pipe'],
          }
        );
        let errOut = '';
        proc.stderr?.on('data', (d) => {
          errOut += d.toString('utf8');
        });
        proc.once('exit', (code) => {
          if (code === 0) {
            resolve({
              success: true,
              message: 'Đã phát âm thanh kiểm tra qua PulseAudio (moon_sink) -> Web Audio.',
            });
          } else {
            resolve({ success: false, message: errOut.trim() || `paplay exited with code ${code}` });
          }
        });
        proc.stdin?.end(pcm);
        setTimeout(() => {
          try {
            proc.kill('SIGKILL');
          } catch {}
          resolve({ success: false, message: 'Audio test chime timed out.' });
        }, 4000).unref();
      });

      if (paplayRes.success) {
        return paplayRes;
      }
      serverLogger.warn('Audio', `paplay verification chime fallback (${paplayRes.message})`);
    }

    for (const sub of session.subscribers) {
      try {
        sub(pcm);
      } catch {}
    }
    return { success: true, message: 'Đã phát âm thanh kiểm tra PCM trực tiếp.' };
  }

  public stopVmAudio(vmId: string): void {
    const session = this.sessions.get(vmId);
    if (!session) return;
    this.sessions.delete(vmId);
    if (session.readerProc) {
      try {
        session.readerProc.kill('SIGTERM');
      } catch {
        // ignore
      }
      session.readerProc = null;
    }
    if (session.pulseProc) {
      try {
        session.pulseProc.kill('SIGTERM');
      } catch {
        // ignore
      }
      session.pulseProc = null;
    }
    if (session.keepAliveFd !== null) {
      try {
        fs.closeSync(session.keepAliveFd);
      } catch {
        // ignore
      }
      session.keepAliveFd = null;
    }
    try {
      if (fs.existsSync(session.fifoPath)) {
        fs.unlinkSync(session.fifoPath);
      }
      if (fs.existsSync(session.pulseRuntimeDir)) {
        fs.rmSync(session.pulseRuntimeDir, { recursive: true, force: true });
      }
    } catch {
      // ignore
    }
  }

  public shutdownAll(): void {
    for (const vmId of Array.from(this.sessions.keys())) {
      this.stopVmAudio(vmId);
    }
  }
}

export const vmAudioService = new VmAudioService();
