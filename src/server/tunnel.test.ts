import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { TunnelInstance, TunnelManager, tunnelManager, TunnelStatus } from './tunnel';
import { rdpHealthChecker } from './rdpHealth';
import { networkManager } from './network';
import { VmManager } from './vmManager';

test('TunnelManager initializes with correct default port and disconnected state without fake IP', () => {
  const manager = new TunnelManager(3389);
  const status = manager.getStatus();
  assert.equal(status.active, false);
  assert.equal(status.isVerified, false);
  assert.equal(status.status, 'DISCONNECTED');
  assert.notEqual(status.publicHost, '159.223.110.159');
});

test('TunnelInstance.parseTunnelOutput ignores bore.pub:7835 connection error lines and parses real allocated ports', () => {
  const inst = new TunnelInstance(3389, 41735);

  inst.parseTunnelOutput('Error: could not connect to bore.pub:7835\nCaused by:\n    timed out\n');
  assert.equal(inst.publicPort, null);
  assert.equal(inst.publicHost, '');
  assert.ok(inst.lastError?.includes('timed out') || inst.lastError?.includes('7835'));

  inst.parseTunnelOutput('\x1B[32mINFO\x1B[0m bore_cli::client: connected to server remote_port=45123\n');
  assert.equal(inst.publicPort, 45123);
  assert.equal(inst.publicHost, '159.223.110.159');

  const inst2 = new TunnelInstance(3390, null);
  inst2.parseTunnelOutput('listening at bore.pub:52341\n');
  assert.equal(inst2.publicPort, 52341);
});

test('TunnelInstance.verifyExternalEndpoint never throws options.port null if tunnel exits mid-check', async () => {
  const localSrv = net.createServer((sock) => {
    sock.once('data', () => {
      // Delay response slightly so tunnel can clear publicPort concurrently
      setTimeout(() => {
        sock.write(
          Buffer.from([
            0x03, 0x00, 0x00, 0x13,
            0x0e, 0xd0, 0x00, 0x00,
            0x12, 0x34, 0x00,
            0x02, 0x01, 0x08, 0x00,
            0x01, 0x00, 0x00, 0x00,
          ])
        );
        sock.end();
      }, 40);
    });
    sock.on('error', () => {});
  });
  await new Promise<void>((resolve) => localSrv.listen(0, '127.0.0.1', resolve));
  const addr = localSrv.address() as { port: number };

  const inst = new TunnelInstance(addr.port, null);
  inst.publicHost = '127.0.0.1';
  inst.publicPort = 45123;
  inst.status = 'CONNECTED';

  try {
    // Simulate bore child exit clearing publicPort while local X.224 check is in flight
    setTimeout(() => {
      inst.publicPort = null;
      inst.publicHost = '';
    }, 10);

    const ok = await inst.verifyExternalEndpoint();
    assert.equal(ok, false);
    assert.equal(inst.isVerified, false);

    // Also verify direct null port invocation returns false cleanly
    inst.publicHost = '127.0.0.1';
    inst.publicPort = null;
    assert.equal(await inst.verifyExternalEndpoint(), false);
  } finally {
    await new Promise<void>((resolve) => localSrv.close(() => resolve()));
  }
});

test('rdpHealthChecker.checkRdp and networkManager.checkPortOpen handle null/invalid ports gracefully', async () => {
  const resNull = await rdpHealthChecker.checkRdp('127.0.0.1', null as unknown as number, 500);
  assert.equal(resNull.connected, false);
  assert.equal(resNull.rdpNegotiated, false);
  assert.equal(resNull.error, 'INVALID_ENDPOINT');

  const resZero = await rdpHealthChecker.checkRdp('127.0.0.1', 0, 500);
  assert.equal(resZero.connected, false);
  assert.equal(resZero.error, 'INVALID_ENDPOINT');

  assert.equal(await networkManager.checkPortOpen('127.0.0.1', null as unknown as number, 500), false);
  assert.equal(await networkManager.checkPortOpen('127.0.0.1', -1, 500), false);
});

test('VmManager.createVm completes Debian 12 provisioning cleanly without options.port null when bore tunnel returns publicPort=null', async () => {
  const statePath = path.resolve(process.cwd(), 'data', 'vm-state.json');
  const hadOriginalState = fs.existsSync(statePath);
  const originalStateRaw = hadOriginalState ? fs.readFileSync(statePath, 'utf8') : null;

  const originalStartTunnelForVm = tunnelManager.startTunnelForVm.bind(tunnelManager);
  const testVmId = `vm-test-null-port-${Date.now().toString(36)}`;
  const mgr = new VmManager();

  // Simulate bore.pub:7835 blocked/unreachable returning publicPort: null
  tunnelManager.startTunnelForVm = async (): Promise<TunnelStatus> => ({
    active: false,
    publicHost: '',
    publicPort: null,
    publicEndpoint: 'Chưa cấu hình tunnel công khai',
    isVerified: false,
    status: 'ERROR',
    lastError: 'Error: could not connect to bore.pub:7835 (timed out)',
  });

  try {
    const provisionedPromise = new Promise<{ ok: boolean; status: string; reason?: string }>((resolve) => {
      mgr
        .createVm({
          id: testVmId,
          name: 'Test Null Port Guard VM',
          osId: 'debian-12',
          onProvisioned: (vm) => resolve({ ok: true, status: vm.status }),
          onProvisionFailed: (vm, reason) => resolve({ ok: false, status: vm.status, reason }),
        })
        .catch((err) => resolve({ ok: false, status: 'Threw', reason: String(err) }));
    });

    const outcome = await provisionedPromise;
    assert.equal(outcome.ok, true, `Expected provisioning to succeed cleanly, got error: ${outcome.reason}`);
    assert.equal(outcome.status, 'Ready');
  } finally {
    tunnelManager.startTunnelForVm = originalStartTunnelForVm;
    await mgr.deleteVm(testVmId).catch(() => {});
    tunnelManager.stop(testVmId);
    if (hadOriginalState && originalStateRaw !== null) {
      fs.writeFileSync(statePath, originalStateRaw, { encoding: 'utf8', mode: 0o600 });
    }
  }
});

test('TunnelInstance.start and reload suppress WARN spam and skip bore spawn when bore.pub:7835 is firewall-blocked', async () => {
  const { serverLogger } = await import('./logger');
  TunnelInstance.resetRelayProbeCache();
  TunnelInstance.customRelayProbe = async () => ({
    reachable: false,
    reason: 'Outbound TCP to bore.pub:7835 timed out (blocked by container egress firewall).',
  });

  const emitted: Array<{ level: string; msg: string }> = [];
  const onLog = (entry: { level: string; component: string; message: string }) => {
    if (entry.component === 'TunnelInstance') {
      emitted.push({ level: entry.level, msg: entry.message });
    }
  };
  serverLogger.on('log', onLog);

  const inst = new TunnelInstance(3389, null);
  try {
    const startRes = await inst.start({ forceProbe: true });
    assert.equal(startRes.status, 'DISCONNECTED');
    assert.equal(startRes.publicPort, null);
    assert.equal(inst.child, null);

    // Repeating start() while cached unreachable should not emit duplicate warnings or spawn bore
    await inst.start();
    assert.equal(inst.child, null);

    const reloadRes = await inst.reload();
    assert.equal(reloadRes.status, 'DISCONNECTED');
    assert.equal(reloadRes.publicPort, null);
    assert.equal(inst.child, null);

    const warningsOrErrors = emitted.filter((e) => e.level === 'WARN' || e.level === 'ERROR');
    assert.equal(warningsOrErrors.length, 0, `Expected 0 WARN/ERROR logs, got: ${JSON.stringify(warningsOrErrors)}`);
  } finally {
    inst.stop();
    serverLogger.off('log', onLog);
    TunnelInstance.customRelayProbe = null;
    TunnelInstance.resetRelayProbeCache();
  }
});

test('VmManager.reloadIp falls back cleanly to real local egress endpoint when bore.pub:7835 is blocked', async () => {
  const statePath = path.resolve(process.cwd(), 'data', 'vm-state.json');
  const hadOriginalState = fs.existsSync(statePath);
  const originalStateRaw = hadOriginalState ? fs.readFileSync(statePath, 'utf8') : null;

  const originalReloadTunnel = tunnelManager.reloadTunnel.bind(tunnelManager);
  tunnelManager.reloadTunnel = async (): Promise<TunnelStatus> => ({
    active: false,
    publicHost: '',
    publicPort: null,
    publicEndpoint: 'Chưa cấu hình tunnel công khai',
    isVerified: false,
    status: 'DISCONNECTED',
    lastError: 'Outbound TCP to bore.pub:7835 timed out (blocked by container egress firewall).',
  });

  const mgr = new VmManager();
  let createdVmId: string | null = null;
  try {
    let target = mgr.getPrimaryVm();
    if (!target) {
      target = await mgr.createVm({
        id: `vm-test-reload-${Date.now().toString(36)}`,
        name: 'Test Reload IP VM',
        osId: 'debian-12',
        ownerIp: '198.51.100.205',
      });
      createdVmId = target.id;
    }

    const result = await mgr.reloadIp(target.id);
    assert.equal(result.success, true);
    assert.equal(result.mode, 'local_egress_fallback');
    assert.equal(result.relayAvailable, false);
    assert.ok(result.relayNotice && result.relayNotice.length > 0);
    assert.equal(result.port, target.localPort);
    assert.ok(result.newEndpoint.endsWith(`:${target.localPort}`));
    assert.equal(result.vm.status, 'Ready');
  } finally {
    tunnelManager.reloadTunnel = originalReloadTunnel;
    if (createdVmId) {
      await mgr.deleteVm(createdVmId).catch(() => {});
      tunnelManager.stop(createdVmId);
    }
    if (hadOriginalState && originalStateRaw !== null) {
      fs.writeFileSync(statePath, originalStateRaw, { encoding: 'utf8', mode: 0o600 });
    }
  }
});

test('TunnelInstance fails over to backup relay provider when primary provider refuses connection', async () => {
  const { parseRelayProvidersFromEnv } = await import('./tunnel');
  const origBackupEnv = process.env.BACKUP_RELAY_HOSTS;
  process.env.BACKUP_RELAY_HOSTS = 'backup-eu.example.com:7840=203.0.113.45,backup-us.example.com';

  try {
    const envProviders = parseRelayProvidersFromEnv();
    assert.equal(envProviders.length, 3);
    assert.equal(envProviders[0].host, 'bore.pub');
    assert.equal(envProviders[0].isBackup, false);
    assert.equal(envProviders[1].host, 'backup-eu.example.com');
    assert.equal(envProviders[1].port, 7840);
    assert.equal(envProviders[1].publicHost, '203.0.113.45');
    assert.equal(envProviders[1].isBackup, true);

    TunnelInstance.resetRelayProbeCache();
    TunnelInstance.customRelayProviders = [
      { id: 'bore.pub:7835', label: 'Primary Relay (bore.pub)', host: 'bore.pub', port: 7835, publicHost: '159.223.110.159', isBackup: false },
      { id: 'backup-eu.example.com:7840', label: 'Backup Relay (backup-eu.example.com)', host: 'backup-eu.example.com', port: 7840, publicHost: '203.0.113.45', isBackup: true },
    ];
    TunnelInstance.customRelayProbe = async (host) => {
      if (host === 'bore.pub') {
        return { reachable: false, reason: 'Connection refused by bore.pub' };
      }
      return { reachable: true };
    };

    const inst = new TunnelInstance(3389, null);
    const chosen = await (inst as unknown as {
      selectReachableProvider: (opts?: { forceProbe?: boolean; preferBackup?: boolean }) => Promise<{ id: string; publicHost?: string; isBackup: boolean } | null>;
    }).selectReachableProvider({ forceProbe: true });

    assert.ok(chosen, 'Expected reachable backup relay provider to be selected');
    assert.equal(chosen.id, 'backup-eu.example.com:7840');
    assert.equal(chosen.isBackup, true);
    assert.ok(inst.refusedProviders.some((r) => r.includes('bore.pub:7835')));

    inst.activeProvider = chosen as typeof inst.activeProvider;
    inst.parseTunnelOutput('listening at backup-eu.example.com:51234\n');
    assert.equal(inst.publicHost, '203.0.113.45');
    assert.equal(inst.publicPort, 51234);
    assert.equal(inst.getStatus().isBackupProvider, true);
    assert.equal(inst.getStatus().providerId, 'backup-eu.example.com:7840');
    inst.stop();
  } finally {
    TunnelInstance.customRelayProviders = null;
    TunnelInstance.customRelayProbe = null;
    TunnelInstance.resetRelayProbeCache();
    if (origBackupEnv === undefined) {
      delete process.env.BACKUP_RELAY_HOSTS;
    } else {
      process.env.BACKUP_RELAY_HOSTS = origBackupEnv;
    }
  }
});

