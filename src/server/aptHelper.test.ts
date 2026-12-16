import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildDpkgRepairShellSteps,
  buildResilientAptInstallCommand,
  isValidDebianPackageSpec,
  parseBrokenDpkgPackages,
  resolveAptSourceOverrideArgs,
} from './aptHelper';

test('parseBrokenDpkgPackages extracts Reinst-required packages from dpkg --audit', () => {
  const sampleAudit = [
    'The following packages are in a mess due to serious problems during',
    'installation.  They must be reinstalled for them (and any packages',
    'that depend on them) to function properly:',
    ' util-linux           miscellaneous system utilities',
    ' libaudit1:amd64      Dynamic library for security auditing',
    '',
    'The following packages are only half configured, probably due to problems',
    'configuring them the first time.  The configuration should be retried using',
    'dpkg --configure <package> or the configure menu option in dselect:',
    ' libc-bin             GNU C Library: Binaries',
  ].join('\n');

  const parsed = parseBrokenDpkgPackages(sampleAudit);
  assert.deepEqual(parsed, ['util-linux', 'libaudit1:amd64']);
});

test('parseBrokenDpkgPackages merges Reinst-required packages from dpkg-query status abbreviations', () => {
  const status = [
    'libc-bin\tii ',
    'util-linux\tiHR',
    'xrdp\tiFR',
    'bash\tii ',
  ].join('\n');

  const parsed = parseBrokenDpkgPackages('', status);
  assert.deepEqual(parsed, ['util-linux', 'xrdp']);
});

test('resolveAptSourceOverrideArgs isolates Debian bookworm when Ubuntu jammy sources are present', () => {
  const args = resolveAptSourceOverrideArgs({
    osRelease: 'ID=debian\nVERSION_CODENAME=bookworm\n',
    hasDebianSources: true,
    legacySourcesList: '# comment\ndeb http://archive.ubuntu.com/ubuntu/ jammy main restricted\n',
  });
  assert.deepEqual(args, ['-o', 'Dir::Etc::SourceList=/dev/null']);

  const commentedArgs = resolveAptSourceOverrideArgs({
    osRelease: 'ID=debian\nVERSION_CODENAME=bookworm\n',
    hasDebianSources: true,
    legacySourcesList: '# deb http://archive.ubuntu.com/ubuntu/ jammy main\ndeb http://deb.debian.org/debian bookworm main\n',
  });
  assert.deepEqual(commentedArgs, []);
});

test('buildResilientAptInstallCommand includes dpkg --configure -a and reinstall for broken packages', () => {
  const cmd = buildResilientAptInstallCommand(['xrdp', 'tigervnc-standalone-server'], {
    brokenPackages: ['util-linux'],
    aptSourceArgs: ['-o', 'Dir::Etc::SourceList=/dev/null'],
  });

  assert.match(cmd, /dpkg --configure -a --force-confdef --force-confold/);
  assert.match(cmd, /apt-get -o Dir::Etc::SourceList=\/dev\/null install -y --reinstall .* util-linux\b/);
  assert.match(cmd, /apt-get -o Dir::Etc::SourceList=\/dev\/null install -y --fix-missing .* xrdp tigervnc-standalone-server/);
});

test('buildDpkgRepairShellSteps and isValidDebianPackageSpec reject unsafe shell tokens', () => {
  assert.equal(isValidDebianPackageSpec('util-linux'), true);
  assert.equal(isValidDebianPackageSpec('xrdp; rm -rf /'), false);

  const steps = buildDpkgRepairShellSteps(['util-linux', 'bad;pkg']);
  assert.match(steps, /util-linux/);
  assert.doesNotMatch(steps, /bad;pkg/);
});
