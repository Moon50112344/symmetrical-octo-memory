import net from 'node:net';
import { serverLogger } from './logger';

export interface RfbDimensions {
  width: number;
  height: number;
}

export function computeScaledPixelCoords(
  normX: number,
  normY: number,
  width: number,
  height: number
): { x: number; y: number } {
  const safeW = Math.max(1, Math.round(width));
  const safeH = Math.max(1, Math.round(height));
  const nx = Number.isFinite(normX) ? Math.max(0, Math.min(1, normX)) : 0;
  const ny = Number.isFinite(normY) ? Math.max(0, Math.min(1, normY)) : 0;
  return {
    x: Math.min(safeW - 1, Math.max(0, Math.round(nx * (safeW - 1)))),
    y: Math.min(safeH - 1, Math.max(0, Math.round(ny * (safeH - 1)))),
  };
}

export function encodeRfbPointerPacket(buttonMask: number, x: number, y: number): Buffer {
  const buf = Buffer.allocUnsafe(6);
  buf[0] = 5; // RFB PointerEvent
  buf[1] = buttonMask & 0xff;
  buf.writeUInt16BE(Math.max(0, Math.min(65535, Math.round(x))), 2);
  buf.writeUInt16BE(Math.max(0, Math.min(65535, Math.round(y))), 4);
  return buf;
}

export function encodeRfbKeyPacket(keysym: number, down: boolean): Buffer {
  const buf = Buffer.allocUnsafe(8);
  buf[0] = 4; // RFB KeyEvent
  buf[1] = down ? 1 : 0;
  buf[2] = 0;
  buf[3] = 0;
  buf.writeUInt32BE(keysym >>> 0, 4);
  return buf;
}

interface PooledRfbConnection {
  vmId: string;
  host: string;
  port: number;
  socket: net.Socket;
  width: number;
  height: number;
  lastUsedAt: number;
  buttonMask: number;
  lastX: number;
  lastY: number;
}

/**
 * Lightweight RFB 3.8 control-only client.
 * Performs handshake + ServerInit (to discover framebuffer dimensions) WITHOUT sending
 * FramebufferUpdateRequest, so it incurs zero pixel bandwidth while forwarding mouse & key events
 * when users view the VM via MJPEG Stream or JPG Snapshot mode.
 */
export class RfbControlManager {
  private pool: Map<string, PooledRfbConnection> = new Map();
  private connecting: Map<string, Promise<PooledRfbConnection>> = new Map();

  private connect(vmId: string, host: string, port: number): Promise<PooledRfbConnection> {
    const existing = this.pool.get(vmId);
    if (
      existing &&
      existing.host === host &&
      existing.port === port &&
      !existing.socket.destroyed &&
      existing.socket.writable
    ) {
      existing.lastUsedAt = Date.now();
      return Promise.resolve(existing);
    }

    if (existing) {
      try {
        existing.socket.destroy();
      } catch {}
      this.pool.delete(vmId);
    }

    const inflight = this.connecting.get(vmId);
    if (inflight) return inflight;

    const promise = new Promise<PooledRfbConnection>((resolve, reject) => {
      const socket = net.createConnection({ host, port });
      socket.setNoDelay(true);

      let stage: 'version' | 'sec_list' | 'sec_result' | 'server_init' | 'ready' = 'version';
      let rx = Buffer.alloc(0);
      let settled = false;

      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        try {
          socket.destroy();
        } catch {}
        this.pool.delete(vmId);
        reject(err);
      };

      const timeout = setTimeout(() => fail(new Error(`RFB control connect timeout (${host}:${port})`)), 3000);

      socket.on('error', (err) => {
        if (!settled) {
          fail(err);
        } else {
          this.pool.delete(vmId);
        }
      });

      socket.on('close', () => {
        if (!settled) {
          fail(new Error('RFB control socket closed during handshake'));
        } else if (this.pool.get(vmId)?.socket === socket) {
          this.pool.delete(vmId);
        }
      });

      socket.on('data', (chunk: Buffer) => {
        if (stage === 'ready') {
          // Discard unsolicited server traffic (bell/cut-text) cleanly
          return;
        }
        rx = Buffer.concat([rx, chunk]);

        try {
          while (true) {
            if (stage === 'version') {
              if (rx.length < 12) return;
              const serverVer = rx.subarray(0, 12).toString('ascii');
              if (!serverVer.startsWith('RFB ')) {
                throw new Error(`Invalid RFB banner: ${serverVer}`);
              }
              rx = rx.subarray(12);
              const minor = Number.parseInt(serverVer.slice(8, 11), 10);
              const replyVer = minor >= 8 ? 'RFB 003.008\n' : minor >= 7 ? 'RFB 003.007\n' : 'RFB 003.003\n';
              socket.write(Buffer.from(replyVer, 'ascii'));
              stage = 'sec_list';
            }

            if (stage === 'sec_list') {
              if (rx.length < 1) return;
              const numTypes = rx[0];
              if (numTypes === 0) {
                throw new Error('RFB server rejected connection');
              }
              if (rx.length < 1 + numTypes) return;
              const types = Array.from(rx.subarray(1, 1 + numTypes));
              rx = rx.subarray(1 + numTypes);
              if (!types.includes(1)) {
                throw new Error(`RFB server requires unsupported auth types: [${types.join(',')}]`);
              }
              socket.write(Buffer.from([1])); // SecurityType None
              stage = 'sec_result';
            }

            if (stage === 'sec_result') {
              if (rx.length < 4) return;
              const result = rx.readUInt32BE(0);
              rx = rx.subarray(4);
              if (result !== 0) {
                throw new Error(`RFB security handshake failed (${result})`);
              }
              socket.write(Buffer.from([1])); // ClientInit shared=true
              stage = 'server_init';
            }

            if (stage === 'server_init') {
              if (rx.length < 24) return;
              const width = rx.readUInt16BE(0);
              const height = rx.readUInt16BE(2);
              const nameLen = rx.readUInt32BE(20);
              if (rx.length < 24 + nameLen) return;
              rx = rx.subarray(24 + nameLen);
              stage = 'ready';
              clearTimeout(timeout);

              const conn: PooledRfbConnection = {
                vmId,
                host,
                port,
                socket,
                width: width > 0 ? width : 1280,
                height: height > 0 ? height : 720,
                lastUsedAt: Date.now(),
                buttonMask: 0,
                lastX: Math.round((width || 1280) / 2),
                lastY: Math.round((height || 720) / 2),
              };
              socket.unref();
              this.pool.set(vmId, conn);
              settled = true;
              resolve(conn);
              return;
            }
          }
        } catch (err) {
          fail(err instanceof Error ? err : new Error(String(err)));
        }
      });
    }).finally(() => {
      this.connecting.delete(vmId);
    });

    this.connecting.set(vmId, promise);
    return promise;
  }

  public async getDimensions(vmId: string, host: string, port: number): Promise<RfbDimensions> {
    try {
      const conn = await this.connect(vmId, host, port);
      return { width: conn.width, height: conn.height };
    } catch {
      return { width: 1280, height: 720 };
    }
  }

  public async sendMouse(
    vmId: string,
    host: string,
    port: number,
    options: {
      action: 'move' | 'click' | 'down' | 'up' | 'wheel';
      normX?: number;
      normY?: number;
      button?: 'left' | 'middle' | 'right';
      direction?: 'up' | 'down';
      ticks?: number;
    }
  ): Promise<boolean> {
    try {
      const conn = await this.connect(vmId, host, port);
      conn.lastUsedAt = Date.now();
      const coords =
        typeof options.normX === 'number' && typeof options.normY === 'number'
          ? computeScaledPixelCoords(options.normX, options.normY, conn.width, conn.height)
          : { x: conn.lastX, y: conn.lastY };
      conn.lastX = coords.x;
      conn.lastY = coords.y;

      const btnBit = options.button === 'right' ? 4 : options.button === 'middle' ? 2 : 1;

      if (options.action === 'move') {
        conn.socket.write(encodeRfbPointerPacket(conn.buttonMask, coords.x, coords.y));
        return true;
      }

      if (options.action === 'down') {
        conn.buttonMask |= btnBit;
        conn.socket.write(encodeRfbPointerPacket(conn.buttonMask, coords.x, coords.y));
        return true;
      }

      if (options.action === 'up') {
        conn.buttonMask &= ~btnBit;
        conn.socket.write(encodeRfbPointerPacket(conn.buttonMask, coords.x, coords.y));
        return true;
      }

      if (options.action === 'wheel') {
        const wheelBit = options.direction === 'up' ? 8 : 16;
        const count = Math.max(1, Math.min(8, Math.round(options.ticks || 3)));
        for (let i = 0; i < count; i++) {
          conn.socket.write(encodeRfbPointerPacket(conn.buttonMask | wheelBit, coords.x, coords.y));
          conn.socket.write(encodeRfbPointerPacket(conn.buttonMask, coords.x, coords.y));
        }
        return true;
      }

      // Click
      conn.socket.write(encodeRfbPointerPacket(0, coords.x, coords.y));
      conn.socket.write(encodeRfbPointerPacket(btnBit, coords.x, coords.y));
      await new Promise((r) => setTimeout(r, 35));
      if (!conn.socket.destroyed) {
        conn.socket.write(encodeRfbPointerPacket(0, coords.x, coords.y));
      }
      conn.buttonMask = 0;
      return true;
    } catch (err) {
      serverLogger.debug('RfbControl', `Mouse input notice for ${vmId}: ${err}`);
      return false;
    }
  }

  public async sendKeys(
    vmId: string,
    host: string,
    port: number,
    options: {
      combo?: number[];
      sequence?: number[];
      single?: { keysym: number; down?: boolean };
    }
  ): Promise<boolean> {
    try {
      const conn = await this.connect(vmId, host, port);
      conn.lastUsedAt = Date.now();

      if (options.single && Number.isFinite(options.single.keysym)) {
        if (typeof options.single.down === 'boolean') {
          conn.socket.write(encodeRfbKeyPacket(options.single.keysym, options.single.down));
        } else {
          conn.socket.write(encodeRfbKeyPacket(options.single.keysym, true));
          conn.socket.write(encodeRfbKeyPacket(options.single.keysym, false));
        }
        return true;
      }

      if (Array.isArray(options.combo) && options.combo.length > 0) {
        const valid = options.combo.filter((k) => Number.isFinite(k) && k > 0);
        if (valid.length === 0) return false;
        if (valid.length === 1) {
          conn.socket.write(encodeRfbKeyPacket(valid[0], true));
          conn.socket.write(encodeRfbKeyPacket(valid[0], false));
          return true;
        }
        const mods = valid.slice(0, -1);
        const trigger = valid[valid.length - 1];
        for (const m of mods) {
          conn.socket.write(encodeRfbKeyPacket(m, true));
        }
        await new Promise((r) => setTimeout(r, 20));
        if (!conn.socket.destroyed) {
          conn.socket.write(encodeRfbKeyPacket(trigger, true));
          conn.socket.write(encodeRfbKeyPacket(trigger, false));
        }
        await new Promise((r) => setTimeout(r, 20));
        if (!conn.socket.destroyed) {
          for (let i = mods.length - 1; i >= 0; i--) {
            conn.socket.write(encodeRfbKeyPacket(mods[i], false));
          }
        }
        return true;
      }

      if (Array.isArray(options.sequence) && options.sequence.length > 0) {
        for (const ks of options.sequence) {
          if (!Number.isFinite(ks) || ks <= 0 || conn.socket.destroyed) continue;
          conn.socket.write(encodeRfbKeyPacket(ks, true));
          conn.socket.write(encodeRfbKeyPacket(ks, false));
        }
        return true;
      }

      return false;
    } catch (err) {
      serverLogger.debug('RfbControl', `Key input notice for ${vmId}: ${err}`);
      return false;
    }
  }

  public closeVm(vmId: string): void {
    const conn = this.pool.get(vmId);
    if (conn) {
      try {
        conn.socket.destroy();
      } catch {}
      this.pool.delete(vmId);
    }
  }

  public closeAll(): void {
    for (const vmId of Array.from(this.pool.keys())) {
      this.closeVm(vmId);
    }
  }
}

export const rfbControlManager = new RfbControlManager();
