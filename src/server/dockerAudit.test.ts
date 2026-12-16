import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

test('Dockerfile uses valid BuildKit heredoc COPY instructions without inline RUN && heredoc traps', () => {
  const dockerfilePath = path.resolve(process.cwd(), 'Dockerfile');
  const content = fs.readFileSync(dockerfilePath, 'utf8');

  assert.match(content, /^# syntax=docker\/dockerfile:1/m);
  assert.match(content, /^COPY <<'EOF' \/usr\/local\/bin\/download-windows-iso\.sh$/m);
  assert.match(content, /^COPY <<'EOF' \/usr\/local\/bin\/wine-launcher$/m);
  assert.match(content, /^COPY <<'EOF' \/usr\/share\/applications\/wine-exe-runner\.desktop$/m);

  // Ensure heredoc terminator is never followed on the next line by && at instruction level
  assert.doesNotMatch(content, /WINE_WRAPPER\s*\n\s*&&/);
  assert.doesNotMatch(content, /^RUN\s+.*cat\s+<<['"]?\w+['"]?[\s\S]*?\n\s*&&/m);

  // Deployment readiness checks
  assert.match(content, /^HEALTHCHECK\s+/m);
  assert.match(content, /CMD\s+\["\.\/node_modules\/\.bin\/tsx",\s*"server\.ts"\]/m);
  assert.match(content, /\/app\/data\/homes/);
  assert.match(content, /\/tmp\/uploads/);
});

test('.dockerignore excludes runtime VM state, homes, and logs', () => {
  const dockerignorePath = path.resolve(process.cwd(), '.dockerignore');
  const content = fs.readFileSync(dockerignorePath, 'utf8');

  for (const entry of ['node_modules', 'dist', 'data/disks', 'data/homes', 'data/share-sessions.json', 'tmp']) {
    assert.ok(content.includes(entry), `.dockerignore must include ${entry}`);
  }
});

test('docker-compose.yml supports multi-environment config and healthcheck', () => {
  const composePath = path.resolve(process.cwd(), 'docker-compose.yml');
  const content = fs.readFileSync(composePath, 'utf8');

  assert.match(content, /shm_size:\s*["']?1gb["']?/);
  assert.match(content, /healthcheck:/);
  assert.match(content, /\$\{PORT:-3000\}/);
  assert.match(content, /\$\{ACCEL:-tcg\}/);
});

test('hypervisor assigns QEMU VNC displays >= 5991 to avoid TigerVNC :1..:64 collisions', () => {
  const hypervisorPath = path.resolve(process.cwd(), 'src/server/hypervisor.ts');
  const content = fs.readFileSync(hypervisorPath, 'utf8');

  assert.match(content, /91 \+ \(Math\.max\(0, hostPort - 3390\) % 100\)/);
  assert.doesNotMatch(content, /const vncDisplay = \(hostPort % 100\) \+ 1;/);
});

test('runtime networking and VM manager do not hardcode Cloud Run hostnames or private egress IPs', () => {
  const vmManagerContent = fs.readFileSync(path.resolve(process.cwd(), 'src/server/vmManager.ts'), 'utf8');
  const networkContent = fs.readFileSync(path.resolve(process.cwd(), 'src/server/network.ts'), 'utf8');

  assert.doesNotMatch(vmManagerContent, /ais-dev-g3czgxt4thcmpa4fqf52fm/);
  assert.doesNotMatch(networkContent, /34\.34\.244\.22/);
});
