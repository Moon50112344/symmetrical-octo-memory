import { describe, it, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { apiRouter } from './api';
import { vmManager } from './vmManager';
import {
  normalizeClientIp,
  extractClientIp,
  checkIpMachineQuota,
  getOwnedVmForIp,
  isVmOwnedByIp,
} from './ipQuota';
import {
  computeWebSocketAccept,
  encodeWsFrame,
  decodeWsFrame,
  attachNovncWsUpgrade,
  attachAudioWsUpgrade,
} from './novncWsProxy';
import { vmAudioService } from './audioService';
import {
  computeScaledPixelCoords,
  encodeRfbPointerPacket,
  encodeRfbKeyPacket,
  RfbControlManager,
} from './rfbControl';

describe('IP Single-Machine Quota Utilities', () => {
  it('normalizes IPv6-mapped IPv4, ports, brackets, and loopback', () => {
    assert.equal(normalizeClientIp('::ffff:66.96.19.1'), '66.96.19.1');
    assert.equal(normalizeClientIp('66.96.19.1:51234'), '66.96.19.1');
    assert.equal(normalizeClientIp('[::1]:3000'), '127.0.0.1');
    assert.equal(normalizeClientIp('::1'), '127.0.0.1');
    assert.equal(normalizeClientIp(''), '127.0.0.1');
  });

  it('extracts first hop client IP from proxy headers accurately', () => {
    assert.equal(
      extractClientIp({
        headers: { 'x-forwarded-for': '66.96.19.1, 10.128.0.2' },
        ip: '127.0.0.1',
      }),
      '66.96.19.1'
    );
    assert.equal(
      extractClientIp({
        headers: {
          'cf-connecting-ip': '198.51.100.77',
          'x-forwarded-for': '66.96.19.1',
        },
      }),
      '198.51.100.77'
    );
    assert.equal(
      extractClientIp({
        headers: { 'x-real-ip': '203.0.113.5' },
      }),
      '203.0.113.5'
    );
  });

  it('enforces max 1 active VM per IP until deleted and keeps other IPs independent', () => {
    const vms = [
      { id: 'vm-default', name: 'Primary', osId: 'debian-12', status: 'Ready' },
      { id: 'vm-user-1', name: 'User1', osId: 'windows-7', status: 'Running', ownerIp: '66.96.19.1' },
    ];

    const blocked = checkIpMachineQuota(vms, '::ffff:66.96.19.1', 1);
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.activeCount, 1);
    assert.equal(blocked.clientIp, '66.96.19.1');
    assert.equal(blocked.existingVm?.id, 'vm-user-1');

    const otherIp = checkIpMachineQuota(vms, '203.0.113.9', 1);
    assert.equal(otherIp.allowed, true);
    assert.equal(otherIp.activeCount, 0);

    // After deletion, quota opens back up
    const afterDelete = checkIpMachineQuota([vms[0]], '66.96.19.1', 1);
    assert.equal(afterDelete.allowed, true);
    assert.equal(afterDelete.activeCount, 0);
  });

  it('strictly isolates owned VMs by client IP so different IPs never share a machine', () => {
    const vms = [
      { id: 'vm-moon-win-01', name: 'Loopback Primary', osId: 'debian-12', status: 'Ready' },
      { id: 'vm-ip-a', name: 'Machine A', osId: 'debian-12', status: 'Ready', ownerIp: '66.96.19.1' },
      { id: 'vm-ip-b', name: 'Machine B', osId: 'debian-12', status: 'Ready', ownerIp: '203.0.113.55' },
    ];

    assert.equal(getOwnedVmForIp(vms, '127.0.0.1')?.id, 'vm-moon-win-01');
    assert.equal(getOwnedVmForIp(vms, '66.96.19.1')?.id, 'vm-ip-a');
    assert.equal(getOwnedVmForIp(vms, '203.0.113.55')?.id, 'vm-ip-b');
    assert.equal(getOwnedVmForIp(vms, '198.51.100.44'), undefined);

    assert.equal(isVmOwnedByIp(vms[1], '66.96.19.1'), true);
    assert.equal(isVmOwnedByIp(vms[1], '203.0.113.55'), false);
    assert.equal(isVmOwnedByIp(vms[0], '203.0.113.55'), false);
    assert.equal(isVmOwnedByIp(vms[0], '127.0.0.1'), true);
  });
});

describe('noVNC RFC 6455 WebSocket-to-TCP RFB Proxy', () => {
  it('computes canonical RFC 6455 Sec-WebSocket-Accept', () => {
    assert.equal(
      computeWebSocketAccept('dGhlIHNhbXBsZSBub25jZQ=='),
      's3pPLMBiTxaQ9kYGzzhZRbK+xOo='
    );
  });

  it('encodes and decodes unmasked and masked WebSocket frames across sizes', () => {
    const small = Buffer.from('RFB 003.008\n', 'ascii');
    const encodedSmall = encodeWsFrame(0x2, small);
    const decodedSmall = decodeWsFrame(encodedSmall);
    assert.ok(decodedSmall);
    assert.equal(decodedSmall.opcode, 0x2);
    assert.equal(decodedSmall.payload.toString('ascii'), 'RFB 003.008\n');

    // 16-bit extended length payload (>125 bytes)
    const medium = Buffer.alloc(300, 0xab);
    const encodedMed = encodeWsFrame(0x2, medium);
    const decodedMed = decodeWsFrame(encodedMed);
    assert.ok(decodedMed);
    assert.equal(decodedMed.payload.length, 300);
    assert.ok(decodedMed.payload.equals(medium));

    // Masked client->server frame
    const rawText = Buffer.from('hello-rfb');
    const mask = Buffer.from([0x12, 0x34, 0x56, 0x78]);
    const maskedPayload = Buffer.alloc(rawText.length);
    for (let i = 0; i < rawText.length; i++) {
      maskedPayload[i] = rawText[i] ^ mask[i % 4];
    }
    const clientFrame = Buffer.concat([
      Buffer.from([0x82, 0x80 | rawText.length]),
      mask,
      maskedPayload,
    ]);
    const parsedClient = decodeWsFrame(clientFrame);
    assert.ok(parsedClient);
    assert.equal(parsedClient.payload.toString('utf8'), 'hello-rfb');
  });

  it('relays binary RFB handshake between WebSocket client and local VNC TCP socket', async () => {
    let tcpServerReceived = Buffer.alloc(0);
    const mockSockets = new Set<net.Socket>();
    const rfbMockServer = net.createServer((socket) => {
      mockSockets.add(socket);
      socket.once('close', () => mockSockets.delete(socket));
      socket.write(Buffer.from('RFB 003.008\n', 'ascii'));
      socket.on('data', (chunk) => {
        tcpServerReceived = Buffer.concat([tcpServerReceived, chunk]);
        if (tcpServerReceived.length >= 12) {
          socket.write(Buffer.from([1, 1])); // 1 security type: None
        }
      });
    });

    await new Promise<void>((resolve) => rfbMockServer.listen(0, '127.0.0.1', resolve));
    const tcpAddr = rfbMockServer.address() as net.AddressInfo;

    const httpServer = http.createServer((_req, res) => {
      res.statusCode = 200;
      res.end('ok');
    });
    attachNovncWsUpgrade(httpServer, (vmId) => {
      if (vmId === 'vm-rfb-test') {
        return { vmId, host: '127.0.0.1', port: tcpAddr.port };
      }
      return null;
    });

    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const httpAddr = httpServer.address() as net.AddressInfo;

    try {
      // Unknown vmId should return HTTP 404 before upgrade
      const rejectStatus = await new Promise<number>((resolve, reject) => {
        const sock = net.connect(httpAddr.port, '127.0.0.1', () => {
          const key = crypto.randomBytes(16).toString('base64');
          sock.write(
            `GET /ws/novnc?vmId=missing HTTP/1.1\r\nHost: 127.0.0.1:${httpAddr.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`
          );
        });
        sock.once('data', (chunk) => {
          const line = chunk.toString('utf8').split('\r\n')[0];
          const code = Number(line.split(' ')[1]);
          sock.destroy();
          resolve(code);
        });
        sock.once('error', reject);
      });
      assert.equal(rejectStatus, 404);

      // Valid vmId should upgrade to 101 and proxy RFB bytes bidirectionally
      const receivedFromServer = await new Promise<Buffer>((resolve, reject) => {
        const key = crypto.randomBytes(16).toString('base64');
        const expectedAccept = computeWebSocketAccept(key);
        const sock = net.connect(httpAddr.port, '127.0.0.1', () => {
          sock.write(
            `GET /ws/novnc?vmId=vm-rfb-test HTTP/1.1\r\nHost: 127.0.0.1:${httpAddr.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Protocol: binary\r\nSec-WebSocket-Version: 13\r\n\r\n`
          );
        });

        let upgraded = false;
        let wsBuf = Buffer.alloc(0);
        let collectedRfb = Buffer.alloc(0);
        let sentClientReply = false;

        sock.on('data', (chunk) => {
          wsBuf = Buffer.concat([wsBuf, chunk]);
          if (!upgraded) {
            const headerEnd = wsBuf.indexOf('\r\n\r\n');
            if (headerEnd === -1) return;
            const headerText = wsBuf.subarray(0, headerEnd).toString('utf8');
            assert.ok(headerText.includes('101 Switching Protocols'));
            assert.ok(headerText.includes(`Sec-WebSocket-Accept: ${expectedAccept}`));
            upgraded = true;
            wsBuf = wsBuf.subarray(headerEnd + 4);
          }

          while (wsBuf.length > 0) {
            const frame = decodeWsFrame(wsBuf);
            if (!frame) break;
            wsBuf = wsBuf.subarray(frame.bytesConsumed);
            if (frame.opcode === 0x2) {
              collectedRfb = Buffer.concat([collectedRfb, frame.payload]);
              if (!sentClientReply && collectedRfb.toString('ascii').includes('RFB 003.008\n')) {
                sentClientReply = true;
                // Send masked client RFB version reply
                const msg = Buffer.from('RFB 003.008\n', 'ascii');
                const mask = Buffer.from([1, 2, 3, 4]);
                const masked = Buffer.alloc(msg.length);
                for (let i = 0; i < msg.length; i++) masked[i] = msg[i] ^ mask[i % 4];
                sock.write(Buffer.concat([Buffer.from([0x82, 0x80 | msg.length]), mask, masked]));
              }
              if (collectedRfb.length >= 14) {
                sock.destroy();
                resolve(collectedRfb);
                return;
              }
            }
          }
        });
        sock.once('error', reject);
      });

      assert.equal(receivedFromServer.subarray(0, 12).toString('ascii'), 'RFB 003.008\n');
      assert.deepEqual(Array.from(receivedFromServer.subarray(12, 14)), [1, 1]);
      assert.equal(tcpServerReceived.toString('ascii'), 'RFB 003.008\n');
    } finally {
      for (const s of mockSockets) {
        s.destroy();
      }
      httpServer.close();
      httpServer.closeAllConnections?.();
      rfbMockServer.close();
    }
  });

  it('rejects cross-IP WebSocket upgrades with 403 and streams isolated VM audio PCM over /ws/audio', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'moon-audio-test-'));
    const vmId = 'vm-audio-ws-test';
    const httpServer = http.createServer((_req, res) => {
      res.statusCode = 200;
      res.end('ok');
    });

    attachNovncWsUpgrade(
      httpServer,
      () => null,
      (_id, req) => extractClientIp(req) === '66.96.19.1'
    );
    attachAudioWsUpgrade(
      httpServer,
      (id) => (id === vmId ? { vmId, homeDir: tmpHome } : null),
      (_id, req) => extractClientIp(req) === '66.96.19.1'
    );

    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const httpAddr = httpServer.address() as net.AddressInfo;

    try {
      // Unauthorized IP gets 403 on both /ws/novnc and /ws/audio
      for (const wsPath of [`/ws/novnc?vmId=${vmId}`, `/ws/audio?vmId=${vmId}`]) {
        const status = await new Promise<number>((resolve, reject) => {
          const sock = net.connect(httpAddr.port, '127.0.0.1', () => {
            const key = crypto.randomBytes(16).toString('base64');
            sock.write(
              `GET ${wsPath} HTTP/1.1\r\nHost: 127.0.0.1:${httpAddr.port}\r\nX-Forwarded-For: 203.0.113.88\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`
            );
          });
          sock.once('data', (chunk) => {
            const code = Number(chunk.toString('utf8').split('\r\n')[0].split(' ')[1]);
            sock.destroy();
            resolve(code);
          });
          sock.once('error', reject);
        });
        assert.equal(status, 403);
      }

      // Authorized IP upgrades /ws/audio and receives PCM audio from playVerificationChime
      const audioBytes = await new Promise<number>((resolve, reject) => {
        const key = crypto.randomBytes(16).toString('base64');
        const sock = net.connect(httpAddr.port, '127.0.0.1', () => {
          sock.write(
            `GET /ws/audio?vmId=${vmId} HTTP/1.1\r\nHost: 127.0.0.1:${httpAddr.port}\r\nX-Forwarded-For: 66.96.19.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`
          );
        });
        let upgraded = false;
        let wsBuf = Buffer.alloc(0);
        let totalPcm = 0;

        sock.on('data', (chunk) => {
          wsBuf = Buffer.concat([wsBuf, chunk]);
          if (!upgraded) {
            const headerEnd = wsBuf.indexOf('\r\n\r\n');
            if (headerEnd === -1) return;
            const headerText = wsBuf.subarray(0, headerEnd).toString('utf8');
            assert.ok(headerText.includes('101 Switching Protocols'));
            upgraded = true;
            wsBuf = wsBuf.subarray(headerEnd + 4);
            void vmAudioService.playVerificationChime(vmId, tmpHome);
          }

          while (wsBuf.length > 0) {
            const frame = decodeWsFrame(wsBuf);
            if (!frame) break;
            wsBuf = wsBuf.subarray(frame.bytesConsumed);
            if (frame.opcode === 0x2) {
              totalPcm += frame.payload.length;
              if (totalPcm >= 4096) {
                sock.destroy();
                resolve(totalPcm);
                return;
              }
            }
          }
        });
        sock.once('error', reject);
      });
      assert.ok(audioBytes >= 4096);
    } finally {
      vmAudioService.stopVmAudio(vmId);
      httpServer.close();
      httpServer.closeAllConnections?.();
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});

describe('REST API Per-IP Single-VM Enforcement & novnc-info', () => {
  let server: http.Server;
  let baseUrl: string;
  const createdVmIds: string[] = [];

  beforeEach(async () => {
    if (!server) {
      const app = express();
      app.set('trust proxy', true);
      app.use(express.json());
      app.use('/api/v1', apiRouter);
      server = http.createServer(app);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const addr = server.address() as net.AddressInfo;
      baseUrl = `http://127.0.0.1:${addr.port}/api/v1`;
    }
  });

  after(async () => {
    for (const id of createdVmIds) {
      try {
        await vmManager.deleteVm(id);
      } catch {
        // ignore
      }
    }
    vmManager.setPrimaryVm('vm-moon-win-01');
    server?.close();
    server?.closeAllConnections?.();
    await new Promise((r) => setTimeout(r, 200));
  });

  it('allows 1 VM for IP 66.96.19.1, rejects 2nd with 409, and unlocks after DELETE', async () => {
    const testIp = '66.96.19.1';

    // Ensure test IP starts with clean 0/1 quota even if a previous run was interrupted
    const preCheck = await (await fetch(`${baseUrl}/ip-quota`, { headers: { 'X-Forwarded-For': testIp } })).json();
    if (preCheck?.existingVm?.id) {
      await fetch(`${baseUrl}/vms/${preCheck.existingVm.id}`, {
        method: 'DELETE',
        headers: { 'X-Forwarded-For': testIp },
      });
    }

    // 1. Initial quota is 0/1
    const q0Res = await fetch(`${baseUrl}/ip-quota`, {
      headers: { 'X-Forwarded-For': testIp },
    });
    assert.equal(q0Res.status, 200);
    const q0 = await q0Res.json();
    assert.equal(q0.allowed, true);
    assert.equal(q0.clientIp, testIp);
    assert.equal(q0.activeCount, 0);

    // 2. First VM creation succeeds
    const c1Res = await fetch(`${baseUrl}/vms`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-For': testIp,
      },
      body: JSON.stringify({ osId: 'debian-12', name: 'Quota Test VM 1' }),
    });
    assert.equal(c1Res.status, 201);
    const c1 = await c1Res.json();
    assert.equal(c1.success, true);
    assert.equal(c1.clientIp, testIp);
    assert.equal(c1.vm.ownerIp, testIp);
    createdVmIds.push(c1.vm.id);

    // 3. Second VM creation from same IP fails with 409 IP_MACHINE_LIMIT_REACHED
    const c2Res = await fetch(`${baseUrl}/vms`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-For': testIp,
      },
      body: JSON.stringify({ osId: 'debian-12', name: 'Quota Test VM 2' }),
    });
    assert.equal(c2Res.status, 409);
    const c2 = await c2Res.json();
    assert.equal(c2.code, 'IP_MACHINE_LIMIT_REACHED');
    assert.equal(c2.existingVm.id, c1.vm.id);

    // 4. novnc-info returns real isolated TigerVNC XFCE4 + audio metadata and ownerIp metadata
    const novncRes = await fetch(`${baseUrl}/vms/${c1.vm.id}/novnc-info`, {
      headers: { 'X-Forwarded-For': testIp },
    });
    assert.equal(novncRes.status, 200);
    const novnc = await novncRes.json();
    assert.equal(novnc.success, true);
    const hasVncBinary = fs.existsSync('/usr/bin/Xtigervnc') || fs.existsSync('/usr/bin/Xvnc');
    assert.equal(novnc.vncAvailable, hasVncBinary);
    if (hasVncBinary) {
      assert.equal(novnc.vncSource, 'tigervnc-xfce4');
      assert.ok(Number.isInteger(novnc.vncPort) && novnc.vncPort >= 5901);
    }
    assert.equal(novnc.wsPath, `/ws/novnc?vmId=${encodeURIComponent(c1.vm.id)}`);
    assert.equal(novnc.audioWsPath, `/ws/audio?vmId=${encodeURIComponent(c1.vm.id)}`);
    assert.equal(novnc.novncUrl, `/novnc.html?vmId=${encodeURIComponent(c1.vm.id)}`);
    assert.equal(novnc.clientIp, testIp);
    assert.equal(novnc.ownerIp, testIp);

    // 4b. Different IP (203.0.113.55) cannot see, access, or delete IP A's VM, and gets its own distinct VM + VNC port!
    const otherIp = '203.0.113.55';
    const preOther = await (await fetch(`${baseUrl}/ip-quota`, { headers: { 'X-Forwarded-For': otherIp } })).json();
    if (preOther?.existingVm?.id) {
      await fetch(`${baseUrl}/vms/${preOther.existingVm.id}`, {
        method: 'DELETE',
        headers: { 'X-Forwarded-For': otherIp },
      });
    }

    const otherConn = await (await fetch(`${baseUrl}/connection`, { headers: { 'X-Forwarded-For': otherIp } })).json();
    assert.equal(otherConn.hasMachine, false);

    const otherList = await (await fetch(`${baseUrl}/vms`, { headers: { 'X-Forwarded-For': otherIp } })).json();
    assert.equal(otherList.vms.length, 0);

    const forbidNovnc = await fetch(`${baseUrl}/vms/${c1.vm.id}/novnc-info`, {
      headers: { 'X-Forwarded-For': otherIp },
    });
    assert.equal(forbidNovnc.status, 403);

    const forbidDel = await fetch(`${baseUrl}/vms/${c1.vm.id}`, {
      method: 'DELETE',
      headers: { 'X-Forwarded-For': otherIp },
    });
    assert.equal(forbidDel.status, 403);

    const cOtherRes = await fetch(`${baseUrl}/vms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': otherIp },
      body: JSON.stringify({ osId: 'debian-12', name: 'Isolated IP B' }),
    });
    assert.equal(cOtherRes.status, 201);
    const cOther = await cOtherRes.json();
    createdVmIds.push(cOther.vm.id);
    const novncOther = await (
      await fetch(`${baseUrl}/vms/${cOther.vm.id}/novnc-info`, {
        headers: { 'X-Forwarded-For': otherIp },
      })
    ).json();
    assert.equal(novncOther.vncAvailable, hasVncBinary);
    if (hasVncBinary) {
      assert.notEqual(novncOther.vncPort, novnc.vncPort, 'Each client IP must run on its own isolated VNC display/port');

      const rfbBanner = await new Promise<string>((resolve, reject) => {
        const sock = net.connect(novnc.vncPort, '127.0.0.1');
        sock.setTimeout(2000);
        sock.once('data', (chunk) => {
          const text = chunk.toString('ascii');
          sock.destroy();
          resolve(text);
        });
        sock.once('timeout', () => {
          sock.destroy();
          reject(new Error(`Timed out reading RFB banner from 127.0.0.1:${novnc.vncPort}`));
        });
        sock.once('error', reject);
      });
      assert.ok(rfbBanner.startsWith('RFB 003.'), `Expected RFB banner, got: ${rfbBanner}`);
    }

    // Cleanup IP B's isolated machine
    const delOther = await fetch(`${baseUrl}/vms/${cOther.vm.id}`, {
      method: 'DELETE',
      headers: { 'X-Forwarded-For': otherIp },
    });
    assert.equal(delOther.status, 200);

    // 5. Deleting the VM unlocks quota back to 0/1
    const delRes = await fetch(`${baseUrl}/vms/${c1.vm.id}`, {
      method: 'DELETE',
      headers: { 'X-Forwarded-For': testIp },
    });
    assert.equal(delRes.status, 200);

    const qAfterDelRes = await fetch(`${baseUrl}/ip-quota`, {
      headers: { 'X-Forwarded-For': testIp },
    });
    const qAfterDel = await qAfterDelRes.json();
    assert.equal(qAfterDel.allowed, true);
    assert.equal(qAfterDel.activeCount, 0);

    // 6. Can now create a replacement VM on that IP and test session sharing security
    const c3Res = await fetch(`${baseUrl}/vms`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-For': testIp,
      },
      body: JSON.stringify({ osId: 'debian-12', name: 'Quota Replacement VM' }),
    });
    assert.equal(c3Res.status, 201);
    const c3 = await c3Res.json();
    createdVmIds.push(c3.vm.id);

    // 7. Session sharing with security warning: guest token allows novnc-info/files, denies DELETE/share, and revokes cleanly
    const guestIp = '198.51.100.77';
    const shareRes = await fetch(`${baseUrl}/vms/${c3.vm.id}/share`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-For': testIp,
      },
      body: JSON.stringify({ ttlHours: 6 }),
    });
    assert.equal(shareRes.status, 200);
    const shareData = await shareRes.json();
    assert.equal(shareData.success, true);
    assert.equal(shareData.active, true);
    assert.ok(shareData.token && shareData.token.length >= 24);
    assert.ok(String(shareData.warning).includes('CẢNH BÁO'));

    // Guest IP without token is blocked with 403
    const blockedGuest = await fetch(`${baseUrl}/vms/${c3.vm.id}/novnc-info`, {
      headers: { 'X-Forwarded-For': guestIp },
    });
    assert.equal(blockedGuest.status, 403);

    // Guest IP WITH valid share token succeeds and sees shareWarning
    const allowedGuest = await fetch(
      `${baseUrl}/vms/${c3.vm.id}/novnc-info?share=${encodeURIComponent(shareData.token)}`,
      { headers: { 'X-Forwarded-For': guestIp } }
    );
    assert.equal(allowedGuest.status, 200);
    const guestInfo = await allowedGuest.json();
    assert.equal(guestInfo.isSharedGuest, true);
    assert.equal(guestInfo.isOwner, false);
    assert.ok(guestInfo.shareWarning && guestInfo.shareWarning.includes('Cảnh báo'));

    // Guest CANNOT delete VM or revoke owner's share link (403 SHARE_OWNER_ONLY)
    const guestDel = await fetch(
      `${baseUrl}/vms/${c3.vm.id}?share=${encodeURIComponent(shareData.token)}`,
      { method: 'DELETE', headers: { 'X-Forwarded-For': guestIp } }
    );
    assert.equal(guestDel.status, 403);
    const guestDelBody = await guestDel.json();
    assert.equal(guestDelBody.code, 'SHARE_OWNER_ONLY');

    // Owner and shared guest can both trigger verification chime over isolated audio pipeline
    const ownerAudioRes = await fetch(`${baseUrl}/vms/${c3.vm.id}/audio-test`, {
      method: 'POST',
      headers: { 'X-Forwarded-For': testIp },
    });
    assert.equal(ownerAudioRes.status, 200);
    const ownerAudio = await ownerAudioRes.json();
    assert.equal(ownerAudio.success, true);

    const guestAudioRes = await fetch(
      `${baseUrl}/vms/${c3.vm.id}/audio-test?share=${encodeURIComponent(shareData.token)}`,
      {
        method: 'POST',
        headers: { 'X-Forwarded-For': guestIp },
      }
    );
    assert.equal(guestAudioRes.status, 200);
    const guestAudio = await guestAudioRes.json();
    assert.equal(guestAudio.success, true);

    // Owner revokes share token -> guest immediately gets 403
    const revokeRes = await fetch(`${baseUrl}/vms/${c3.vm.id}/share`, {
      method: 'DELETE',
      headers: { 'X-Forwarded-For': testIp },
    });
    assert.equal(revokeRes.status, 200);
    const afterRevoke = await fetch(
      `${baseUrl}/vms/${c3.vm.id}/novnc-info?share=${encodeURIComponent(shareData.token)}`,
      { headers: { 'X-Forwarded-For': guestIp } }
    );
    assert.equal(afterRevoke.status, 403);

    await fetch(`${baseUrl}/vms/${c3.vm.id}`, {
      method: 'DELETE',
      headers: { 'X-Forwarded-For': testIp },
    });
  });

  it('builds isolated per-VM PulseAudio & ALSA configs with non-overlapping runtime paths', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'moon-pa-unit-'));
    try {
      const envA = vmAudioService.getAudioEnv('vm-pa-a', path.join(tmpRoot, 'a'));
      const envB = vmAudioService.getAudioEnv('vm-pa-b', path.join(tmpRoot, 'b'));
      assert.notEqual(envA.HOME, envB.HOME);
      if (vmAudioService.isPulseAudioAvailable()) {
        assert.ok(envA.PULSE_SERVER?.startsWith('unix:/tmp/moon-pulse-vm-pa-a/'));
        assert.ok(envB.PULSE_SERVER?.startsWith('unix:/tmp/moon-pulse-vm-pa-b/'));
        assert.notEqual(envA.PULSE_SERVER, envB.PULSE_SERVER);
        const asoundA = fs.readFileSync(path.join(tmpRoot, 'a', '.asoundrc'), 'utf8');
        assert.ok(asoundA.includes('type pulse'));
        const paCfgA = vmAudioService.getPulseConfigContent('/tmp/moon-pulse-vm-pa-a/native');
        assert.ok(paCfgA.includes('sink_name=moon_sink'));
      }
    } finally {
      vmAudioService.stopVmAudio('vm-pa-a');
      vmAudioService.stopVmAudio('vm-pa-b');
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe('Stream MJPEG, JPG Snapshot & Control-Only RFB Bridge', () => {
  it('encodes RFB PointerEvent & KeyEvent binary packets and scales normalized coordinates accurately', () => {
    assert.deepEqual(computeScaledPixelCoords(0.5, 0.5, 1280, 720), { x: 640, y: 360 });
    assert.deepEqual(computeScaledPixelCoords(-1, 2, 1280, 720), { x: 0, y: 719 });

    const ptr = encodeRfbPointerPacket(4, 640, 360);
    assert.equal(ptr.length, 6);
    assert.equal(ptr[0], 5);
    assert.equal(ptr[1], 4);
    assert.equal(ptr.readUInt16BE(2), 640);
    assert.equal(ptr.readUInt16BE(4), 360);

    const key = encodeRfbKeyPacket(0xff0d, true);
    assert.equal(key.length, 8);
    assert.equal(key[0], 4);
    assert.equal(key[1], 1);
    assert.equal(key.readUInt32BE(4), 0xff0d);
  });

  it('connects control-only RFB client without requesting framebuffer updates and forwards mouse/keys', async () => {
    const receivedChunks: Buffer[] = [];
    const sockets = new Set<net.Socket>();
    const serverInit = Buffer.alloc(24 + 4);
    serverInit.writeUInt16BE(1280, 0);
    serverInit.writeUInt16BE(720, 2);
    serverInit.writeUInt32BE(4, 20);
    serverInit.write('Moon', 24, 'ascii');

    const mockRfb = net.createServer((sock) => {
      sockets.add(sock);
      sock.once('close', () => sockets.delete(sock));
      let step = 0;
      sock.write(Buffer.from('RFB 003.008\n', 'ascii'));
      sock.on('data', (chunk) => {
        receivedChunks.push(chunk);
        if (step === 0) {
          step = 1;
          sock.write(Buffer.from([1, 1])); // SecurityType None
        } else if (step === 1) {
          step = 2;
          sock.write(Buffer.alloc(4, 0)); // SecurityResult OK
        } else if (step === 2) {
          step = 3;
          sock.write(serverInit); // ServerInit 1280x720
        }
      });
    });

    await new Promise<void>((resolve) => mockRfb.listen(0, '127.0.0.1', resolve));
    const addr = mockRfb.address() as net.AddressInfo;
    const ctrl = new RfbControlManager();

    try {
      const dims = await ctrl.getDimensions('vm-ctrl-test', '127.0.0.1', addr.port);
      assert.deepEqual(dims, { width: 1280, height: 720 });

      const mouseOk = await ctrl.sendMouse('vm-ctrl-test', '127.0.0.1', addr.port, {
        action: 'click',
        normX: 0.5,
        normY: 0.5,
        button: 'right',
      });
      assert.equal(mouseOk, true);

      const keyOk = await ctrl.sendKeys('vm-ctrl-test', '127.0.0.1', addr.port, {
        combo: [0xffeb, 0x0072],
      });
      assert.equal(keyOk, true);

      await new Promise((r) => setTimeout(r, 40));
      const allBytes = Buffer.concat(receivedChunks);
      // After handshake (12 + 1 + 1 = 14 bytes), packets should only be PointerEvent(5) or KeyEvent(4), never FramebufferUpdateRequest(3)
      const tail = allBytes.subarray(14);
      assert.ok(tail.length >= 6 + 8);
      assert.ok(tail.includes(encodeRfbPointerPacket(4, 640, 360)));
      assert.ok(tail.includes(encodeRfbKeyPacket(0xffeb, true)));
      assert.ok(tail.includes(encodeRfbKeyPacket(0x0072, true)));
      assert.notEqual(tail[0], 3);
    } finally {
      ctrl.closeAll();
      for (const s of sockets) s.destroy();
      mockRfb.close();
    }
  });

  it('exposes Stream MJPEG / JPG Snapshot UI controls in public/novnc.html with SVG icons and zero emojis', () => {
    const html = fs.readFileSync(path.join(process.cwd(), 'public', 'novnc.html'), 'utf8');
    for (const id of [
      'btn-mode-rfb',
      'btn-mode-stream',
      'btn-mode-jpg',
      'range-stream-fps',
      'range-jpg-quality',
      'select-stream-width',
      'btn-capture-jpg-now',
      'stream-stage',
      'stream-img',
    ]) {
      assert.ok(html.includes(id), `Expected public/novnc.html to include #${id}`);
    }
    const emojiRegex = /[\u{1F300}-\u{1FAFF}]/u;
    assert.equal(emojiRegex.test(html), false, 'public/novnc.html must use inline SVG icons instead of emojis');
  });

  it('enforces auth on /screen.jpg, /stream.mjpeg, and /vnc-input endpoints', async () => {
    const app = express();
    app.set('trust proxy', true);
    app.use(express.json());
    app.use('/api/v1', apiRouter);
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as net.AddressInfo;
    const baseUrl = `http://127.0.0.1:${addr.port}/api/v1`;

    try {
      const otherIp = '198.51.100.200';
      const jpgBlocked = await fetch(`${baseUrl}/vms/vm-moon-win-01/screen.jpg`, {
        headers: { 'X-Forwarded-For': otherIp },
      });
      assert.equal(jpgBlocked.status, 403);

      const streamBlocked = await fetch(`${baseUrl}/vms/vm-moon-win-01/stream.mjpeg`, {
        headers: { 'X-Forwarded-For': otherIp },
      });
      assert.equal(streamBlocked.status, 403);

      const inputBlocked = await fetch(`${baseUrl}/vms/vm-moon-win-01/vnc-input`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': otherIp },
        body: JSON.stringify({ type: 'mouse_click', normX: 0.5, normY: 0.5, button: 'left' }),
      });
      assert.equal(inputBlocked.status, 403);

      const infoOwner = await fetch(`${baseUrl}/vms/vm-moon-win-01/novnc-info`, {
        headers: { 'X-Forwarded-For': '127.0.0.1' },
      });
      assert.equal(infoOwner.status, 200);
      const infoJson = await infoOwner.json();
      assert.equal(infoJson.screenJpgPath, '/api/v1/vms/vm-moon-win-01/screen.jpg');
      assert.equal(infoJson.streamMjpegPath, '/api/v1/vms/vm-moon-win-01/stream.mjpeg');
      assert.equal(infoJson.vncInputPath, '/api/v1/vms/vm-moon-win-01/vnc-input');
    } finally {
      server.close();
      server.closeAllConnections?.();
    }
  });
});

