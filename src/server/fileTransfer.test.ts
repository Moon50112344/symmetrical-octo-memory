import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileTransferService } from './fileTransfer';

test('FileTransferService resolves target directory safely', () => {
  const desktop = fileTransferService.resolveTargetDir('/home/Administrator/Desktop');
  assert.equal(desktop, '/home/Administrator/Desktop');

  // Directory traversal should be rejected and fall back to default Desktop
  const traversal = fileTransferService.resolveTargetDir('/home/Administrator/Desktop/../../etc');
  assert.equal(traversal, '/home/Administrator/Desktop');
});

test('FileTransferService handles Mode 1 (folder upload)', async () => {
  const tempFile = '/tmp/test-upload-mode1.txt';
  fs.writeFileSync(tempFile, 'Hello VPS Cloud Windows Test');

  const result = await fileTransferService.handleUploadedFile({
    tempFilePath: tempFile,
    originalFileName: 'test-doc.txt',
    targetDir: '/home/Administrator/Desktop',
    mode: 'folder',
  });

  assert.equal(result.fileName, 'test-doc.txt');
  assert.ok(fs.existsSync(result.filePath));
  assert.equal(result.autoExecuted, undefined);

  // Verify listFiles finds it
  const listing = fileTransferService.listFiles('/home/Administrator/Desktop');
  const found = listing.files.find((f) => f.name === 'test-doc.txt');
  assert.ok(found);
  assert.equal(found.isExecutable, false);

  // Cleanup
  fileTransferService.deleteFile(result.filePath);
  assert.ok(!fs.existsSync(result.filePath));
});

test('FileTransferService handles Mode 2 (auto-execute script)', async () => {
  const tempScript = '/tmp/test-script.sh';
  fs.writeFileSync(tempScript, '#!/bin/sh\necho "Execution Test Passed" > /tmp/test-exec-output.txt\n');

  const result = await fileTransferService.handleUploadedFile({
    tempFilePath: tempScript,
    originalFileName: 'test-installer.sh',
    mode: 'install',
  });

  assert.equal(result.fileName, 'test-installer.sh');
  assert.equal(result.autoExecuted, true);
  assert.ok(result.executionResult);
  assert.equal(result.executionResult.success, true);

  // Cleanup
  fileTransferService.deleteFile(result.filePath);
  if (fs.existsSync('/tmp/test-exec-output.txt')) {
    fs.unlinkSync('/tmp/test-exec-output.txt');
  }
});

test('FileTransferService isolates uploads per vmId and creates software icon & Desktop shortcut for .exe', async () => {
  const vmId = 'test-vm-exe-iso';
  const vmHome = fileTransferService.getBaseHomeForVm(vmId);
  try {
    const resolvedDocs = fileTransferService.resolveTargetDir('Documents', vmId);
    assert.equal(resolvedDocs, path.join(vmHome, 'Documents'));

    // Mode 2: upload a .exe installer (e.g. RobloxPlayerLauncher.exe) and verify icon + Desktop shortcut
    const tempExe = '/tmp/RobloxPlayerLauncher-test.exe';
    fs.writeFileSync(tempExe, Buffer.from('MZ\x90\x00test-pe-stub'));

    const res = await fileTransferService.handleUploadedFile({
      tempFilePath: tempExe,
      originalFileName: 'RobloxPlayerLauncher.exe',
      mode: 'install',
      vmId,
    });

    assert.equal(res.appName, 'Roblox');
    assert.ok(res.appIconUrl);
    assert.ok(res.appIconUrl.includes('/api/v1/files/icon?'));
    assert.ok(res.appIconUrl.includes(`vmId=${vmId}`));
    assert.ok(res.desktopShortcutPath && fs.existsSync(res.desktopShortcutPath));

    const iconFileName = new URLSearchParams(res.appIconUrl.split('?')[1]).get('file') || '';
    const iconDiskPath = fileTransferService.resolveIconPath(iconFileName, vmId);
    assert.ok(iconDiskPath && fs.existsSync(iconDiskPath));

    const listing = fileTransferService.listFiles('Downloads', vmId);
    const listedExe = listing.files.find((f) => f.name === 'RobloxPlayerLauncher.exe');
    assert.ok(listedExe);
    assert.equal(listedExe.isExecutable, true);
    assert.ok(listedExe.appIconUrl?.includes('/api/v1/files/icon?'));
  } finally {
    try {
      execFileSync('wineserver', ['-k'], {
        env: { ...process.env, WINEPREFIX: path.join(vmHome, '.wine') },
        stdio: 'ignore',
        timeout: 2000,
      });
    } catch {
      // ignore if wineserver already exited
    }
    fs.rmSync(vmHome, { recursive: true, force: true });
  }
});

test('FileTransferService rejects executeFile outside allowed VM sandbox', async () => {
  const outsideHost = await fileTransferService.executeFile('/etc/passwd');
  assert.equal(outsideHost.success, false);
  assert.match(outsideHost.output, /ngoài thư mục máy ảo/i);

  const crossVm = await fileTransferService.executeFile('/home/Administrator/Desktop/test.sh', 'vm-isolated-audit');
  assert.equal(crossVm.success, false);
  assert.match(crossVm.output, /ngoài thư mục máy ảo/i);

  const vmHome = fileTransferService.getBaseHomeForVm('vm-isolated-audit');
  if (fs.existsSync(vmHome)) {
    fs.rmSync(vmHome, { recursive: true, force: true });
  }
});

test('FileTransferService enforces Windows 10 Wine prefix and upgrades Win7 registry entries', () => {
  const vmHome = fileTransferService.getBaseHomeForVm('vm-win10-prefix-test');
  const winePrefix = path.join(vmHome, '.wine');
  try {
    fs.mkdirSync(winePrefix, { recursive: true });
    // Simulate an old Windows 7 Wine registry file
    fs.writeFileSync(
      path.join(winePrefix, 'user.reg'),
      'WINE REGISTRY Version 2\n\n[Software\\\\Wine]\n"Version"="win7"\n'
    );
    fs.writeFileSync(
      path.join(winePrefix, 'system.reg'),
      'WINE REGISTRY Version 2\n\n[Software\\\\Microsoft\\\\Windows NT\\\\CurrentVersion]\n"CurrentVersion"="6.1"\n"CurrentBuildNumber"="7601"\n"ProductName"="Microsoft Windows 7"\n'
    );

    fileTransferService.ensureWineWin10Prefix(winePrefix, vmHome);

    const userReg = fs.readFileSync(path.join(winePrefix, 'user.reg'), 'utf8');
    const systemReg = fs.readFileSync(path.join(winePrefix, 'system.reg'), 'utf8');
    assert.ok(userReg.includes('"Version"="win10"'), 'Expected user.reg to be upgraded to win10');
    assert.ok(!userReg.includes('"Version"="win7"'), 'Expected old win7 version entry to be replaced');
    assert.ok(systemReg.includes('"CurrentVersion"="10.0"'));
    assert.ok(systemReg.includes('"CurrentBuildNumber"="19045"'));
    assert.ok(systemReg.includes('"ProductName"="Windows 10 Pro"'));
    assert.ok(fs.existsSync(path.join(winePrefix, '.moon-win10-v1')));
  } finally {
    fs.rmSync(vmHome, { recursive: true, force: true });
  }
});


