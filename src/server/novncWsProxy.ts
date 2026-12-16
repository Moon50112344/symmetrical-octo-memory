import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import { serverLogger } from './logger';
import { vmAudioService } from './audioService';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export interface ParsedWsFrame {
  fin: boolean;
  opcode: number;
  payload: Buffer;
  bytesConsumed: number;
}

export function computeWebSocketAccept(secWebSocketKey: string): string {
  return crypto.createHash('sha1').update(`${secWebSocketKey.trim()}${WS_GUID}`).digest('base64');
}

/**
 * Encodes an unmasked server-to-client RFC 6455 WebSocket frame.
 */
export function encodeWsFrame(opcode: number, payload: Buffer = Buffer.alloc(0)): Buffer {
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

/**
 * Decodes one RFC 6455 WebSocket frame from a buffer if complete; returns null if incomplete.
 */
export function decodeWsFrame(buf: Buffer): ParsedWsFrame | null {
  if (buf.length < 2) return null;
  const b0 = buf[0];
  const b1 = buf[1];
  const fin = Boolean(b0 & 0x80);
  const opcode = b0 & 0x0f;
  const masked = Boolean(b1 & 0x80);
  let payloadLen = b1 & 0x7f;
  let offset = 2;

  if (payloadLen === 126) {
    if (buf.length < offset + 2) return null;
    payloadLen = buf.readUInt16BE(offset);
    offset += 2;
  } else if (payloadLen === 127) {
    if (buf.length < offset + 8) return null;
    const bigLen = buf.readBigUInt64BE(offset);
    if (bigLen > BigInt(16 * 1024 * 1024)) {
      throw new Error('WebSocket frame exceeds 16 MiB safety limit');
    }
    payloadLen = Number(bigLen);
    offset += 8;
  }

  const maskLen = masked ? 4 : 0;
  if (buf.length < offset + maskLen + payloadLen) return null;

  let payload = Buffer.allocUnsafe(payloadLen);
  if (masked) {
    const mask = buf.subarray(offset, offset + 4);
    offset += 4;
    for (let i = 0; i < payloadLen; i++) {
      payload[i] = buf[offset + i] ^ mask[i % 4];
    }
  } else {
    payload = Buffer.from(buf.subarray(offset, offset + payloadLen));
  }

  return {
    fin,
    opcode,
    payload,
    bytesConsumed: offset + payloadLen,
  };
}

export interface NovncVncTarget {
  vmId: string;
  host: string;
  port: number;
}

export interface NovncAudioTarget {
  vmId: string;
  homeDir: string;
}

/**
 * Attaches an RFC 6455 WebSocket-to-TCP RFB/VNC proxy at `/ws/novnc?vmId=<id>` on the HTTP server.
 * Enforces optional per-IP ownership authorization before completing upgrade.
 */
export function attachNovncWsUpgrade(
  httpServer: http.Server,
  resolveTarget: (vmId: string, req: http.IncomingMessage) => NovncVncTarget | null | Promise<NovncVncTarget | null>,
  isAllowed?: (vmId: string, req: http.IncomingMessage) => boolean | Promise<boolean>
): void {
  httpServer.on('upgrade', async (req, clientSocket, head) => {
    const rawUrl = req.url || '/';
    let pathname = '/';
    let vmId = '';
    try {
      const parsed = new URL(rawUrl, 'http://localhost');
      pathname = parsed.pathname;
      vmId = parsed.searchParams.get('vmId')?.trim() || '';
    } catch {
      return;
    }

    if (pathname !== '/ws/novnc') {
      return;
    }

    const upgradeHeader = String(req.headers.upgrade || '').toLowerCase();
    const wsKey = req.headers['sec-websocket-key'];
    if (upgradeHeader !== 'websocket' || typeof wsKey !== 'string' || !wsKey.trim()) {
      clientSocket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      return;
    }

    if (!vmId) {
      clientSocket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\nMissing vmId');
      return;
    }

    if (isAllowed) {
      let ok = false;
      try {
        ok = await Promise.resolve(isAllowed(vmId, req));
      } catch {
        ok = false;
      }
      if (clientSocket.destroyed) return;
      if (!ok) {
        clientSocket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\nIP ownership mismatch');
        return;
      }
    }

    let target: NovncVncTarget | null = null;
    try {
      target = await Promise.resolve(resolveTarget(vmId, req));
    } catch {
      target = null;
    }

    if (clientSocket.destroyed) return;

    if (!target || !Number.isInteger(target.port) || target.port <= 0 || target.port > 65535) {
      clientSocket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\nVNC target unavailable');
      return;
    }

    const tcpSocket = net.createConnection({ host: target.host, port: target.port });
    let handshakeCompleted = false;
    let closed = false;
    let rxBuffer: Buffer = head && head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);

    const cleanup = () => {
      if (closed) return;
      closed = true;
      try {
        tcpSocket.destroy();
      } catch {
        // ignore
      }
      try {
        clientSocket.destroy();
      } catch {
        // ignore
      }
    };

    tcpSocket.setTimeout(5000);
    tcpSocket.once('connect', () => {
      tcpSocket.setTimeout(0);
      tcpSocket.setNoDelay(true);
      if (clientSocket instanceof net.Socket) {
        clientSocket.setNoDelay(true);
      }
      const acceptKey = computeWebSocketAccept(wsKey);
      const reqProtocols = String(req.headers['sec-websocket-protocol'] || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const responseHeaders = [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${acceptKey}`,
      ];
      if (reqProtocols.includes('binary')) {
        responseHeaders.push('Sec-WebSocket-Protocol: binary');
      }
      responseHeaders.push('', '');
      clientSocket.write(responseHeaders.join('\r\n'));
      handshakeCompleted = true;
      serverLogger.info('noVNC', `WebSocket RFB proxy connected for VM ${vmId} -> ${target.host}:${target.port}`, vmId);

      // Process any bytes already received in head
      drainClientFrames();
    });

    const drainClientFrames = () => {
      if (!handshakeCompleted || closed) return;
      try {
        while (rxBuffer.length > 0) {
          const frame = decodeWsFrame(rxBuffer);
          if (!frame) break;
          rxBuffer = rxBuffer.subarray(frame.bytesConsumed);

          if (frame.opcode === 0x8) {
            try {
              clientSocket.write(encodeWsFrame(0x8, frame.payload.subarray(0, 2)));
            } catch {
              // ignore
            }
            cleanup();
            return;
          }
          if (frame.opcode === 0x9) {
            clientSocket.write(encodeWsFrame(0x0a, frame.payload));
            continue;
          }
          if (frame.opcode === 0x0 || frame.opcode === 0x1 || frame.opcode === 0x2) {
            if (frame.payload.length > 0 && !tcpSocket.destroyed) {
              tcpSocket.write(frame.payload);
            }
          }
        }
      } catch (err) {
        serverLogger.warn('noVNC', `WebSocket frame decode error for ${vmId}: ${err}`, vmId);
        cleanup();
      }
    };

    tcpSocket.on('data', (chunk: Buffer) => {
      if (closed || !handshakeCompleted || clientSocket.destroyed) return;
      const ok = clientSocket.write(encodeWsFrame(0x2, chunk));
      if (!ok && !tcpSocket.isPaused()) {
        tcpSocket.pause();
      }
    });

    clientSocket.on('drain', () => {
      if (!closed && !tcpSocket.destroyed && tcpSocket.isPaused()) {
        tcpSocket.resume();
      }
    });

    tcpSocket.on('timeout', () => {
      if (!handshakeCompleted) {
        clientSocket.end('HTTP/1.1 504 Gateway Timeout\r\nConnection: close\r\n\r\nVNC connect timeout');
      }
      cleanup();
    });

    tcpSocket.on('error', (err) => {
      if (!handshakeCompleted) {
        clientSocket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\nVNC socket unreachable');
      }
      serverLogger.debug('noVNC', `VNC TCP error for ${vmId}: ${err.message}`, vmId);
      cleanup();
    });

    tcpSocket.on('close', () => {
      if (handshakeCompleted && !closed) {
        try {
          clientSocket.write(encodeWsFrame(0x8));
        } catch {
          // ignore
        }
      }
      cleanup();
    });

    clientSocket.on('data', (chunk: Buffer) => {
      if (closed) return;
      rxBuffer = Buffer.concat([rxBuffer, chunk]);
      drainClientFrames();
    });

    clientSocket.on('error', () => cleanup());
    clientSocket.on('close', () => cleanup());
  });
}

/**
 * Attaches a live PCM audio WebSocket stream at `/ws/audio?vmId=<id>` on the HTTP server.
 * Streams raw 44100 Hz, 2-channel, S16_LE PCM bytes from the VM's isolated ALSA FIFO.
 */
export function attachAudioWsUpgrade(
  httpServer: http.Server,
  resolveAudioTarget: (vmId: string, req: http.IncomingMessage) => NovncAudioTarget | null | Promise<NovncAudioTarget | null>,
  isAllowed?: (vmId: string, req: http.IncomingMessage) => boolean | Promise<boolean>
): void {
  httpServer.on('upgrade', async (req, clientSocket, head) => {
    const rawUrl = req.url || '/';
    let pathname = '/';
    let vmId = '';
    try {
      const parsed = new URL(rawUrl, 'http://localhost');
      pathname = parsed.pathname;
      vmId = parsed.searchParams.get('vmId')?.trim() || '';
    } catch {
      return;
    }

    if (pathname !== '/ws/audio') {
      return;
    }

    const upgradeHeader = String(req.headers.upgrade || '').toLowerCase();
    const wsKey = req.headers['sec-websocket-key'];
    if (upgradeHeader !== 'websocket' || typeof wsKey !== 'string' || !wsKey.trim()) {
      clientSocket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      return;
    }

    if (!vmId) {
      clientSocket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\nMissing vmId');
      return;
    }

    if (isAllowed) {
      let ok = false;
      try {
        ok = await Promise.resolve(isAllowed(vmId, req));
      } catch {
        ok = false;
      }
      if (clientSocket.destroyed) return;
      if (!ok) {
        clientSocket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\nIP ownership mismatch');
        return;
      }
    }

    let target: NovncAudioTarget | null = null;
    try {
      target = await Promise.resolve(resolveAudioTarget(vmId, req));
    } catch {
      target = null;
    }

    if (clientSocket.destroyed) return;
    if (!target) {
      clientSocket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\nAudio target unavailable');
      return;
    }

    const acceptKey = computeWebSocketAccept(wsKey);
    clientSocket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${acceptKey}`,
        '',
        '',
      ].join('\r\n')
    );

    let closed = false;
    let rxBuffer: Buffer = head && head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);

    const unsubscribe = vmAudioService.subscribe(target.vmId, target.homeDir, (pcmChunk) => {
      if (closed || clientSocket.destroyed) return;
      try {
        clientSocket.write(encodeWsFrame(0x2, pcmChunk));
      } catch {
        cleanup();
      }
    });

    const cleanup = () => {
      if (closed) return;
      closed = true;
      unsubscribe();
      try {
        clientSocket.destroy();
      } catch {
        // ignore
      }
    };

    const drainFrames = () => {
      if (closed) return;
      try {
        while (rxBuffer.length > 0) {
          const frame = decodeWsFrame(rxBuffer);
          if (!frame) break;
          rxBuffer = rxBuffer.subarray(frame.bytesConsumed);
          if (frame.opcode === 0x8) {
            try {
              clientSocket.write(encodeWsFrame(0x8, frame.payload.subarray(0, 2)));
            } catch {}
            cleanup();
            return;
          }
          if (frame.opcode === 0x9) {
            clientSocket.write(encodeWsFrame(0x0a, frame.payload));
          }
        }
      } catch {
        cleanup();
      }
    };

    drainFrames();
    clientSocket.on('data', (chunk: Buffer) => {
      if (closed) return;
      rxBuffer = Buffer.concat([rxBuffer, chunk]);
      drainFrames();
    });
    clientSocket.on('error', cleanup);
    clientSocket.on('close', cleanup);
  });
}
