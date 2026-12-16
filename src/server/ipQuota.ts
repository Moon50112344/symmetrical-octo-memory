export interface IpQuotaVmLike {
  id: string;
  name: string;
  osId: string;
  status: string;
  ownerIp?: string;
}

export interface IpMachineQuotaResult {
  allowed: boolean;
  clientIp: string;
  activeCount: number;
  maxMachines: number;
  existingVm?: {
    id: string;
    name: string;
    osId: string;
    status: string;
  };
  error?: string;
}

/**
 * Normalizes IPv6-mapped IPv4 addresses (e.g. ::ffff:66.96.19.1 -> 66.96.19.1)
 * and loopback aliases into a canonical string for reliable IP comparison.
 */
export function normalizeClientIp(rawIp?: string | null): string {
  if (!rawIp || typeof rawIp !== 'string') {
    return '127.0.0.1';
  }
  let ip = rawIp.trim();
  if (!ip) return '127.0.0.1';

  // Strip port if someone passed ip:port (IPv4)
  if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(ip)) {
    ip = ip.split(':')[0];
  }
  // Strip IPv6 bracket wrapper [::1]:1234
  const bracketMatch = ip.match(/^\[([^\]]+)\](?::\d+)?$/);
  if (bracketMatch) {
    ip = bracketMatch[1];
  }
  // Strip IPv6-mapped IPv4 prefix
  if (ip.toLowerCase().startsWith('::ffff:')) {
    ip = ip.slice(7);
  }
  if (ip === '::1') {
    return '127.0.0.1';
  }
  return ip;
}

/**
 * Extracts the real client IP from Express/Node request headers and socket address,
 * prioritizing X-Forwarded-For (first client hop), CF-Connecting-IP, and X-Real-IP.
 */
export function extractClientIp(req: {
  headers?: Record<string, string | string[] | undefined>;
  ip?: string;
  socket?: { remoteAddress?: string | null };
}): string {
  const headers = req.headers || {};
  const pickHeader = (name: string): string | undefined => {
    const val = headers[name] ?? headers[name.toLowerCase()];
    if (Array.isArray(val)) return val[0];
    return typeof val === 'string' ? val : undefined;
  };

  const cfIp = pickHeader('cf-connecting-ip');
  if (cfIp && cfIp.trim()) {
    return normalizeClientIp(cfIp);
  }

  const xff = pickHeader('x-forwarded-for');
  if (xff && xff.trim()) {
    const firstHop = xff.split(',')[0]?.trim();
    if (firstHop) {
      return normalizeClientIp(firstHop);
    }
  }

  const realIp = pickHeader('x-real-ip');
  if (realIp && realIp.trim()) {
    return normalizeClientIp(realIp);
  }

  if (req.ip) {
    return normalizeClientIp(req.ip);
  }

  if (req.socket?.remoteAddress) {
    return normalizeClientIp(req.socket.remoteAddress);
  }

  return '127.0.0.1';
}

/**
 * Enforces the rule that each client IP address may only use at most `maxMachines`
 * active (non-deleted) VM until that VM is deleted.
 */
export function checkIpMachineQuota(
  vms: IpQuotaVmLike[],
  rawClientIp: string,
  maxMachines = 1
): IpMachineQuotaResult {
  const clientIp = normalizeClientIp(rawClientIp);
  const ownedVms = vms.filter(
    (vm) => vm.ownerIp && normalizeClientIp(vm.ownerIp) === clientIp
  );

  if (ownedVms.length >= maxMachines) {
    const existing = ownedVms[0];
    return {
      allowed: false,
      clientIp,
      activeCount: ownedVms.length,
      maxMachines,
      existingVm: {
        id: existing.id,
        name: existing.name,
        osId: existing.osId,
        status: existing.status,
      },
      error: `Địa chỉ IP ${clientIp} chỉ được phép sử dụng tối đa ${maxMachines} máy ảo cùng lúc (hiện đang dùng '${existing.name}' [${existing.id}]). Vui lòng xóa máy ảo hiện tại trước khi tạo máy mới.`,
    };
  }

  return {
    allowed: true,
    clientIp,
    activeCount: ownedVms.length,
    maxMachines,
  };
}

/**
 * Resolves the unique VM owned by a client IP address so different IPs never share the same VM.
 */
export function getOwnedVmForIp<T extends IpQuotaVmLike>(vms: T[], rawClientIp: string): T | undefined {
  const clientIp = normalizeClientIp(rawClientIp);
  const owned = vms.find((vm) => vm.ownerIp && normalizeClientIp(vm.ownerIp) === clientIp);
  if (owned) return owned;

  // Legacy/default unowned primary VM is strictly restricted to local loopback only
  if (clientIp === '127.0.0.1') {
    return vms.find((vm) => vm.id === 'vm-moon-win-01' && !vm.ownerIp);
  }
  return undefined;
}

/**
 * Checks whether the given VM belongs to the requesting client IP.
 */
export function isVmOwnedByIp(vm: IpQuotaVmLike | undefined | null, rawClientIp: string): boolean {
  if (!vm) return false;
  const clientIp = normalizeClientIp(rawClientIp);
  if (vm.ownerIp) {
    return normalizeClientIp(vm.ownerIp) === clientIp;
  }
  return clientIp === '127.0.0.1';
}

