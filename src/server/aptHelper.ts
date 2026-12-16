import { execSync } from 'node:child_process';
import fs from 'node:fs';

const SAFE_PKG_SPEC_RE = /^[a-z0-9][a-z0-9+.-]{0,127}(?::[a-z0-9-]+)?$/;
const SAFE_APT_ARG_RE = /^[a-zA-Z0-9=/:._-]+$/;

export function isValidDebianPackageSpec(pkg: string): boolean {
  return SAFE_PKG_SPEC_RE.test(pkg);
}

/**
 * Parses `dpkg --audit` and optional `dpkg-query` status output for packages
 * flagged as Reinst-required (`iHR` / `must be reinstalled`).
 */
export function parseBrokenDpkgPackages(auditOutput: string, statusAbbrevOutput = ''): string[] {
  const broken = new Set<string>();

  if (auditOutput) {
    const lines = auditOutput.split(/\r?\n/);
    let inReinstallSection = false;
    for (const rawLine of lines) {
      const line = rawLine.replace(/\r/g, '');
      if (/serious problems during installation|must be reinstalled/i.test(line)) {
        inReinstallSection = true;
        continue;
      }
      if (!inReinstallSection) {
        continue;
      }
      if (!line.trim()) {
        inReinstallSection = false;
        continue;
      }
      if (/^The following packages\b/i.test(line)) {
        inReinstallSection = false;
        continue;
      }
      const match = /^\s+([a-z0-9][a-z0-9+.-]{0,127}(?::[a-z0-9-]+)?)(?:\s|$)/.exec(line);
      if (match && isValidDebianPackageSpec(match[1])) {
        broken.add(match[1]);
      }
    }
  }

  if (statusAbbrevOutput) {
    for (const rawLine of statusAbbrevOutput.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      const parts = trimmed.split(/\s+/);
      if (parts.length < 2) continue;
      const [pkg, statusAbbrev] = parts;
      if (statusAbbrev.length >= 3 && statusAbbrev[2] === 'R' && isValidDebianPackageSpec(pkg)) {
        broken.add(pkg);
      }
    }
  }

  return Array.from(broken);
}

/**
 * Prevents repo-mixing on Debian 12 Bookworm containers where `/etc/apt/sources.list`
 * contains Ubuntu (`archive.ubuntu.com` / `security.ubuntu.com`) lines alongside
 * `/etc/apt/sources.list.d/debian.sources`.
 */
export function resolveAptSourceOverrideArgs(params?: {
  osRelease?: string;
  hasDebianSources?: boolean;
  legacySourcesList?: string;
}): string[] {
  let osRelease = params?.osRelease;
  let hasDebianSources = params?.hasDebianSources;
  let legacySourcesList = params?.legacySourcesList;

  try {
    if (osRelease === undefined && fs.existsSync('/etc/os-release')) {
      osRelease = fs.readFileSync('/etc/os-release', 'utf8');
    }
    if (hasDebianSources === undefined) {
      hasDebianSources = fs.existsSync('/etc/apt/sources.list.d/debian.sources');
    }
    if (legacySourcesList === undefined && fs.existsSync('/etc/apt/sources.list')) {
      legacySourcesList = fs.readFileSync('/etc/apt/sources.list', 'utf8');
    }
  } catch {
    return [];
  }

  if (!osRelease || !hasDebianSources || !legacySourcesList) {
    return [];
  }

  const isDebian = /\bID=debian\b/i.test(osRelease) && /bookworm/i.test(osRelease);
  if (!isDebian) {
    return [];
  }

  const hasActiveUbuntuRepo = legacySourcesList
    .split(/\r?\n/)
    .some((line) => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) return false;
      return /(?:archive|security)\.ubuntu\.com\/ubuntu/i.test(trimmed);
    });

  return hasActiveUbuntuRepo ? ['-o', 'Dir::Etc::SourceList=/dev/null'] : [];
}

function formatAptSourceArgs(aptSourceArgs: string[] = []): string {
  return aptSourceArgs
    .filter((arg) => SAFE_APT_ARG_RE.test(arg))
    .join(' ');
}

export function buildDpkgRepairShellSteps(
  brokenPackages: string[],
  aptSourceArgs: string[] = []
): string {
  const safeBroken = brokenPackages.filter(isValidDebianPackageSpec);
  const aptOptFlag = formatAptSourceArgs(aptSourceArgs);
  const nonInteractiveEnv = 'DEBIAN_FRONTEND=noninteractive DEBCONF_NONINTERACTIVE_SEEN=true UCF_FORCE_CONFFOLD=1';
  const aptPrefix = aptOptFlag ? `${nonInteractiveEnv} apt-get ${aptOptFlag}` : `${nonInteractiveEnv} apt-get`;

  const steps = [
    'rm -rf /var/cache/apt/archives/partial/* && mkdir -p /var/cache/apt/archives/partial',
    `${nonInteractiveEnv} dpkg --configure -a --force-confdef --force-confold </dev/null || true`,
  ];

  if (safeBroken.length > 0) {
    steps.push(
      `${aptPrefix} update </dev/null && ${aptPrefix} install -y --reinstall --fix-broken --fix-missing -o DPkg::Lock::Timeout=120 -o Dpkg::Options::="--force-confdef" -o Dpkg::Options::="--force-confold" --no-install-recommends ${safeBroken.join(' ')} </dev/null`
    );
  } else {
    steps.push(
      `${aptPrefix} install -y -f -o DPkg::Lock::Timeout=120 -o Dpkg::Options::="--force-confdef" -o Dpkg::Options::="--force-confold" --no-install-recommends </dev/null || true`
    );
  }

  return steps.join(' && ');
}

export function buildResilientAptInstallCommand(
  packages: string[],
  options?: {
    brokenPackages?: string[];
    aptSourceArgs?: string[];
  }
): string {
  const safePackages = packages.filter(isValidDebianPackageSpec);
  const brokenPackages = options?.brokenPackages ?? [];
  const aptSourceArgs = options?.aptSourceArgs ?? [];
  const aptOptFlag = formatAptSourceArgs(aptSourceArgs);
  const nonInteractiveEnv = 'DEBIAN_FRONTEND=noninteractive DEBCONF_NONINTERACTIVE_SEEN=true UCF_FORCE_CONFFOLD=1';
  const aptPrefix = aptOptFlag ? `${nonInteractiveEnv} apt-get ${aptOptFlag}` : `${nonInteractiveEnv} apt-get`;

  const repairSteps = buildDpkgRepairShellSteps(brokenPackages, aptSourceArgs);
  if (safePackages.length === 0) {
    return `${repairSteps} && apt-get clean && rm -rf /var/cache/apt/archives/*.deb /var/cache/apt/archives/partial/*`;
  }

  return [
    repairSteps,
    `${aptPrefix} update </dev/null`,
    `${aptPrefix} install -y --fix-missing -o DPkg::Lock::Timeout=120 -o Dpkg::Options::="--force-confdef" -o Dpkg::Options::="--force-confold" --no-install-recommends ${safePackages.join(' ')} </dev/null`,
    'apt-get clean && rm -rf /var/cache/apt/archives/*.deb /var/cache/apt/archives/partial/*',
  ].join(' && ');
}

export function detectBrokenDpkgPackagesFromHost(): string[] {
  let auditOutput = '';
  let statusOutput = '';
  try {
    auditOutput = execSync('dpkg --audit 2>&1 || true', { encoding: 'utf8', timeout: 5000 });
  } catch {
    auditOutput = '';
  }
  try {
    statusOutput = execSync("dpkg-query -W -f='${Package}\\t${db:Status-Abbrev}\\n' 2>/dev/null || true", {
      encoding: 'utf8',
      timeout: 5000,
    });
  } catch {
    statusOutput = '';
  }
  return parseBrokenDpkgPackages(auditOutput, statusOutput);
}
