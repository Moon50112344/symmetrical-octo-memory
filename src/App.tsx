/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect } from 'react';
import {
  Copy,
  Check,
  Eye,
  EyeOff,
  RefreshCw,
  Plus,
  Play,
  RotateCcw,
  Power,
  ShieldAlert,
  Server,
  Trash2,
  Cpu,
  Layers,
  HardDrive,
} from 'lucide-react';
import { ServerLogsTerminal } from './components/ServerLogsTerminal';
import { CloudWebTerminal } from './components/CloudWebTerminal';
import { VmMetricsChart } from './components/VmMetricsChart';
import { OsSelector, DebianLogo, Windows7Logo, Windows10Logo } from './components/OsSelector';
import { CreateVmModal } from './components/CreateVmModal';
import { SupportedOsId, OsDefinition } from './server/imageManager';
import {
  Download,
  ShieldCheck,
  CheckCircle2,
  Globe,
  Terminal as TerminalIcon,
  Network,
  AlertTriangle,
} from 'lucide-react';
import { WindowsAppTroubleshootModal } from './components/WindowsAppTroubleshootModal';
import { VmDisplayViewer } from './components/VmDisplayViewer';
import { FileUploadManager } from './components/FileUploadManager';

interface ConnectionInfo {
  hasMachine?: boolean;
  clientIp?: string;
  ipAddress: string;
  realEgressIp?: string;
  ingressHost?: string;
  port?: number;
  publicEndpoint?: string;
  connectionAddress?: string;
  username: string;
  password: string;
  status: string;
  lifecycleState?: string;
  lifecycleLabel?: string;
  vmId?: string;
  osId?: SupportedOsId;
  osName?: string;
  isVerified?: boolean;
  directTcpBlocked?: boolean;
  novncUrl?: string;
  ipQuota?: {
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
  };
  ipProvider?: string;
  isBackupProvider?: boolean;
  refusedProviders?: string[];
  installCompleted?: boolean;
  bootMode?: 'iso' | 'disk';
  hardwareProfile?: Record<string, string>;
  oomDetected?: boolean;
  remediation?: string;
  securityWarning?: string;
  networkNotice?: string;
  failureReason?: string;
  statusMessage?: string;
}

interface VmItem {
  id: string;
  name: string;
  osId: SupportedOsId;
  osName: string;
  status: string;
  lifecycleState?: string;
  ipAddress: string;
  publicEndpoint: string;
  cores: number;
  memoryMb: number;
  diskGb: number;
  securityWarning?: string;
}

export default function App() {
  const [data, setData] = useState<ConnectionInfo | null>(null);
  const [vms, setVms] = useState<VmItem[]>([]);
  const [osList, setOsList] = useState<OsDefinition[]>([]);
  const [selectedOsFilter, setSelectedOsFilter] = useState<SupportedOsId>('debian-12');
  const [loading, setLoading] = useState<boolean>(true);
  const [actionLoading, setActionLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [showPassword, setShowPassword] = useState<boolean>(false);
  const [copiedField, setCopiedField] = useState<string | null>(null);
  const [isCreateModalOpen, setIsCreateModalOpen] = useState<boolean>(false);
  const [isTroubleshootModalOpen, setIsTroubleshootModalOpen] = useState<boolean>(false);
  const [isReloadingIp, setIsReloadingIp] = useState<boolean>(false);
  const [reloadSuccessMsg, setReloadSuccessMsg] = useState<string | null>(null);
  const [reloadNoticeMsg, setReloadNoticeMsg] = useState<string | null>(null);
  const [reloadErrorMsg, setReloadErrorMsg] = useState<string | null>(null);

  // Fetch supported OS catalog
  const fetchOsList = async () => {
    try {
      const res = await fetch('/api/v1/os-list');
      if (res.ok) {
        const json = await res.json();
        if (json.success && Array.isArray(json.osList)) {
          setOsList(json.osList);
        }
      }
    } catch {
      // ignore
    }
  };

  // Fetch all VMs
  const fetchVms = async () => {
    try {
      const res = await fetch('/api/v1/vms');
      if (res.ok) {
        const json = await res.json();
        if (json.success && Array.isArray(json.vms)) {
          setVms(json.vms);
        }
      }
    } catch {
      // ignore
    }
  };

  // Fetch active connection info
  const fetchConnection = async () => {
    try {
      setLoading(true);
      setError(null);
      const res = await fetch('/api/v1/connection');
      if (!res.ok) {
        throw new Error(`Máy chủ phản hồi mã lỗi ${res.status}`);
      }
      const json = await res.json();
      if (json.success) {
        const hasMachine = json.hasMachine !== false && Boolean(json.vmId);
        const port = json.port || 3389;
        const ipAddr = json.ipAddress || '';
        const endpoint = json.publicEndpoint || json.connectionAddress || (ipAddr ? `${ipAddr}:${port}` : '');
        setData({
          hasMachine,
          clientIp: json.clientIp || json.ipQuota?.clientIp,
          ipAddress: ipAddr,
          realEgressIp: json.realEgressIp,
          ingressHost: json.ingressHost,
          port,
          publicEndpoint: endpoint,
          connectionAddress: endpoint,
          username: json.username || '',
          password: json.password || '',
          status: json.status || (hasMachine ? 'Ready' : 'Unallocated'),
          lifecycleState: json.lifecycleState,
          lifecycleLabel: json.lifecycleLabel,
          vmId: json.vmId,
          osId: json.osId || 'debian-12',
          osName: json.osName || 'Debian 12',
          isVerified: json.isVerified,
          directTcpBlocked: json.directTcpBlocked,
          novncUrl: json.novncUrl,
          ipQuota: json.ipQuota,
          ipProvider: json.ipProvider,
          isBackupProvider: json.isBackupProvider,
          refusedProviders: json.refusedProviders,
          installCompleted: json.installCompleted,
          bootMode: json.bootMode,
          hardwareProfile: json.hardwareProfile,
          oomDetected: json.oomDetected,
          remediation: json.remediation,
          securityWarning: json.securityWarning,
          networkNotice: json.networkNotice,
          failureReason: json.failureReason,
          statusMessage: json.statusMessage,
        });
        if (json.osId) {
          setSelectedOsFilter(json.osId);
        }
      } else {
        throw new Error(json.error || 'Không thể tải thông tin kết nối máy ảo.');
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchOsList();
    fetchVms();
    fetchConnection();
  }, []);

  // Real-time polling while provisioning/installing/booting/verifying
  useEffect(() => {
    if (
      data &&
      data.hasMachine !== false &&
      (data.ipAddress.includes('...') ||
        data.status === 'Queued' ||
        data.status === 'Preparing' ||
        data.status === 'Downloading Image' ||
        data.status === 'Creating Disk' ||
        data.status === 'Installing' ||
        data.status === 'Booting' ||
        data.lifecycleState === 'PENDING' ||
        data.lifecycleState === 'DOWNLOADING_ISO' ||
        data.lifecycleState === 'PREPARING' ||
        data.lifecycleState === 'INSTALLING' ||
        data.lifecycleState === 'REBOOTING' ||
        data.lifecycleState === 'BOOTING' ||
        data.lifecycleState === 'CONFIGURING_NETWORK' ||
        data.lifecycleState === 'CONFIGURING_RDP' ||
        data.lifecycleState === 'VERIFYING')
    ) {
      const timer = setTimeout(() => {
        fetchConnection();
        fetchVms();
      }, 2500);
      return () => clearTimeout(timer);
    }
  }, [data]);

  const handleProvisionDedicatedDebian = async () => {
    setActionLoading(true);
    try {
      const res = await fetch('/api/v1/vms', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          osId: 'debian-12',
          name: `Cloud Linux (${data?.clientIp || data?.ipQuota?.clientIp || 'My IP'})`,
        }),
      });
      if (res.ok) {
        await Promise.all([fetchConnection(), fetchVms()]);
      }
    } finally {
      setActionLoading(false);
    }
  };

  // VM Lifecycle Handlers
  const handleSelectVm = async (vmId: string) => {
    try {
      setActionLoading(true);
      const res = await fetch(`/api/v1/vms/${vmId}/select`, { method: 'POST' });
      if (res.ok) {
        await fetchConnection();
        await fetchVms();
      }
    } finally {
      setActionLoading(false);
    }
  };

  const handleVmAction = async (action: 'start' | 'restart' | 'shutdown' | 'force-stop' | 'rebuild' | 'delete') => {
    if (!data?.vmId) return;
    setActionLoading(true);
    try {
      const res = await fetch(`/api/v1/vms/${data.vmId}/${action}`, { method: 'POST' });
      if (res.ok) {
        await fetchConnection();
        await fetchVms();
      }
    } finally {
      setActionLoading(false);
    }
  };

  const handleCopy = async (field: 'ip' | 'username' | 'password' | 'endpoint', value: string) => {
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      setCopiedField(field);
      setTimeout(() => {
        setCopiedField((current) => (current === field ? null : current));
      }, 2000);
    } catch {
      const textArea = document.createElement('textarea');
      textArea.value = value;
      textArea.style.position = 'fixed';
      textArea.style.left = '-9999px';
      document.body.appendChild(textArea);
      textArea.select();
      try {
        document.execCommand('copy');
        setCopiedField(field);
        setTimeout(() => {
          setCopiedField((current) => (current === field ? null : current));
        }, 2000);
      } catch {
        // ignore
      }
      document.body.removeChild(textArea);
    }
  };

  const handleReloadIp = async (preferBackup = false) => {
    setIsReloadingIp(true);
    setReloadSuccessMsg(null);
    setReloadNoticeMsg(null);
    setReloadErrorMsg(null);
    try {
      const res = await fetch('/api/v1/reload-ip', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ vmId: data?.vmId, preferBackup }),
      });
      const json = await res.json();
      if (json.success) {
        if (json.relayAvailable === false) {
          setReloadNoticeMsg(
            json.relayNotice ||
              json.message ||
              `Đã cập nhật IP Egress thật (${json.newEndpoint}). Public TCP Relay đang bị tường lửa Cloud Run chặn.`
          );
          setTimeout(() => setReloadNoticeMsg(null), 10000);
        } else {
          setReloadSuccessMsg(`Đã cấp phát IP & Cổng kết nối mới (${json.provider || 'Relay'}): ${json.newEndpoint}`);
          setTimeout(() => setReloadSuccessMsg(null), 8000);
        }
        await fetchConnection();
        await fetchVms();
      } else {
        throw new Error(json.error || 'Không thể đổi IP.');
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setReloadErrorMsg(`Lỗi đổi IP: ${msg}`);
    } finally {
      setIsReloadingIp(false);
    }
  };

  const currentVm = vms.find((v) => v.id === data?.vmId);
  const activeOsId = data?.osId || currentVm?.osId || 'debian-12';
  const isWindows7 = activeOsId === 'windows-7';
  const isWindows10 = activeOsId === 'windows-10';

  return (
    <main className="min-h-screen bg-[#070b14] text-white flex flex-col items-center justify-start p-4 sm:p-6 md:p-8 font-sans selection:bg-[#2f8bff]/30 selection:text-white">
      <div className="w-full max-w-4xl py-4 space-y-6">
        {/* Brand Header */}
        <header className="flex flex-col items-center text-center">
          <div className="mb-3 flex items-center justify-center">
            <img
              src="https://moonstudio.us.ci/logo.jpg"
              alt="Moon Studio Official Logo"
              className="h-16 sm:h-20 w-auto object-contain rounded-lg border border-[#1e2a44] bg-[#0d1424] shadow-sm"
            />
          </div>
          <div className="flex items-center gap-2 mb-1">
            <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-white">
              Moon Studio
            </h1>
            <span className="px-2 py-0.5 text-xs font-semibold uppercase tracking-wider rounded border border-[#2f8bff]/40 text-[#2f8bff] bg-[#2f8bff]/10">
              BETA
            </span>
          </div>
          <p className="text-sm sm:text-base font-medium text-[#8a99ad]">
            Cloud VPS — Debian 12, Windows 10 & Windows 7
          </p>
        </header>

        {/* Operating System Selection Cards (Section IV) */}
        <section className="bg-[#0d1424] border border-[#1e2a44] rounded-xl p-4 sm:p-5 shadow-xl">
          <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
            <div>
              <h2 className="text-sm font-bold text-white tracking-wide flex items-center gap-2">
                <Server className="w-4 h-4 text-[#2f8bff]" />
                Hệ điều hành được hỗ trợ (Operating Systems)
              </h2>
              <p className="text-xs text-[#8a99ad]">
                Hỗ trợ Debian 12, Windows 10 (UEFI + TPM 2.0) và Windows 7. Chọn hoặc tạo máy ảo theo từng hệ điều hành.
              </p>
            </div>

            <button
              type="button"
              onClick={() => setIsCreateModalOpen(true)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#2f8bff] hover:bg-[#2573d9] text-white text-xs font-semibold shadow-md shadow-[#2f8bff]/20 transition-colors"
            >
              <Plus className="w-4 h-4" />
              Tạo máy ảo mới
            </button>
          </div>

          {osList.length > 0 && (
            <OsSelector
              selectedOs={selectedOsFilter}
              onSelectOs={(osId) => {
                setSelectedOsFilter(osId);
                // Check if user has VM of this OS, switch to it
                const matchingVm = vms.find((v) => v.osId === osId);
                if (matchingVm && matchingVm.id !== data?.vmId) {
                  handleSelectVm(matchingVm.id);
                } else if (!matchingVm) {
                  setIsCreateModalOpen(true);
                }
              }}
              osList={osList}
            />
          )}

          {/* VM Switcher Pills */}
          {vms.length > 1 && (
            <div className="mt-4 pt-3 border-t border-[#1e2a44]/70 flex items-center gap-2 flex-wrap text-xs">
              <span className="text-[#8a99ad] font-semibold text-[11px] uppercase tracking-wider">
                Danh sách VM:
              </span>
              {vms.map((vm) => {
                const isActive = vm.id === data?.vmId;
                return (
                  <button
                    key={vm.id}
                    type="button"
                    onClick={() => handleSelectVm(vm.id)}
                    className={`inline-flex items-center gap-2 px-2.5 py-1 rounded-lg border text-xs font-medium transition-colors ${
                      isActive
                        ? 'bg-[#2f8bff]/20 border-[#2f8bff] text-white shadow-sm'
                        : 'bg-[#070b14] border-[#1e2a44] text-[#8a99ad] hover:text-white'
                    }`}
                  >
                    {vm.osId === 'windows-10' ? (
                      <Windows10Logo className="w-3.5 h-3.5" />
                    ) : vm.osId === 'windows-7' ? (
                      <Windows7Logo className="w-3.5 h-3.5" />
                    ) : (
                      <DebianLogo className="w-3.5 h-3.5" />
                    )}
                    <span>{vm.name}</span>
                    <span
                      className={`text-[10px] font-mono px-1 rounded bg-[#1e2a44] ${
                        vm.status === 'Failed' || vm.status === 'Stopped' ? 'text-red-400' : 'text-[#42d6a0]'
                      }`}
                    >
                      {vm.status}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </section>

        {/* User Connection Card (Section VIII & VI) */}
        <section className="bg-[#0d1424] border border-[#1e2a44] rounded-xl p-5 sm:p-7 shadow-2xl relative space-y-6">
          {/* Active VM Status Header & Action Controls */}
          <div className="flex flex-wrap items-center justify-between gap-3 pb-4 border-b border-[#1e2a44]">
            <div className="flex items-center gap-3">
              <div className="p-2 rounded-lg bg-[#070b14] border border-[#1e2a44]">
                {isWindows10 ? (
                  <Windows10Logo className="w-7 h-7" />
                ) : isWindows7 ? (
                  <Windows7Logo className="w-7 h-7" />
                ) : (
                  <DebianLogo className="w-7 h-7" />
                )}
              </div>
              <div>
                <div className="flex items-center gap-2">
                  <h3 className="text-base font-bold text-white tracking-tight">
                    {currentVm?.name || data?.osName || 'Cloud VPS Instance'}
                  </h3>
                  <span
                    className={`px-2 py-0.5 rounded text-[11px] font-mono font-bold uppercase border ${
                      data?.status === 'Online' || data?.status === 'Ready' || data?.status === 'Running'
                        ? 'bg-[#42d6a0]/10 text-[#42d6a0] border-[#42d6a0]/30'
                        : data?.status === 'Installing' || data?.status === 'Booting'
                        ? 'bg-[#2f8bff]/10 text-[#2f8bff] border-[#2f8bff]/30 animate-pulse'
                        : data?.status === 'Stopped' || data?.status === 'Failed'
                        ? 'bg-red-500/10 text-red-400 border-red-500/30'
                        : 'bg-amber-500/10 text-amber-400 border-amber-500/30'
                    }`}
                  >
                    {data?.status || 'INITIALIZING'}
                  </span>
                  {data?.lifecycleState && (
                    <span className="px-2 py-0.5 rounded text-[10px] font-mono font-semibold uppercase border border-[#1e2a44] bg-[#070b14] text-[#8a99ad]">
                      {data.lifecycleState}
                    </span>
                  )}
                </div>
                <p className="text-xs text-[#8a99ad] font-mono">
                  ID: {data?.vmId} • Cấu hình: {currentVm?.cores || 2} vCPU, {currentVm?.memoryMb || 2048}MB RAM
                  {data?.bootMode ? ` • Boot: ${data.bootMode === 'disk' ? 'QCOW2 Disk' : 'Installer ISO'}` : ''}
                </p>
              </div>
            </div>

            {/* Lifecycle Buttons */}
            <div className="flex items-center gap-1.5 flex-wrap">
              {data?.status === 'Stopped' || data?.status === 'Failed' ? (
                <button
                  type="button"
                  disabled={actionLoading}
                  onClick={() => handleVmAction('start')}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-[#42d6a0]/10 hover:bg-[#42d6a0]/20 text-[#42d6a0] border border-[#42d6a0]/30 text-xs font-medium transition-colors"
                  title="Khởi động máy ảo"
                >
                  <Play className="w-3.5 h-3.5" /> Bật máy
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    disabled={actionLoading}
                    onClick={() => handleVmAction('restart')}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-[#070b14] hover:bg-[#1e2a44] text-[#8a99ad] hover:text-white border border-[#1e2a44] text-xs font-medium transition-colors"
                    title="Khởi động lại ACPI"
                  >
                    <RotateCcw className="w-3.5 h-3.5" /> Khởi động lại
                  </button>
                  <button
                    type="button"
                    disabled={actionLoading}
                    onClick={() => handleVmAction('shutdown')}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-[#070b14] hover:bg-[#1e2a44] text-[#8a99ad] hover:text-amber-400 border border-[#1e2a44] text-xs font-medium transition-colors"
                    title="Tắt máy mềm ACPI"
                  >
                    <Power className="w-3.5 h-3.5" /> Tắt máy
                  </button>
                  <button
                    type="button"
                    disabled={actionLoading}
                    onClick={() => handleVmAction('force-stop')}
                    className="inline-flex items-center gap-1 px-2 py-1.5 rounded-lg bg-red-500/10 hover:bg-red-500/20 text-red-400 border border-red-500/30 text-xs font-medium transition-colors"
                    title="Cưỡng chế dừng ngay lập tức (SIGKILL)"
                  >
                    Dừng gấp
                  </button>
                </>
              )}

              <button
                type="button"
                disabled={actionLoading}
                onClick={() => handleVmAction('rebuild')}
                className="inline-flex items-center gap-1 px-2 py-1.5 rounded-lg bg-[#070b14] hover:bg-[#1e2a44] text-[#8a99ad] hover:text-white border border-[#1e2a44] text-xs font-medium transition-colors"
                title="Tái tạo lại hệ thống VM"
              >
                Tái tạo
              </button>

              <button
                type="button"
                disabled={isReloadingIp || actionLoading}
                onClick={() => handleReloadIp(false)}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-[#42d6a0]/10 hover:bg-[#42d6a0]/20 text-[#42d6a0] border border-[#42d6a0]/30 text-xs font-medium transition-colors cursor-pointer disabled:opacity-50"
                title="Tải lại IP và cấp phát cổng kết nối mới"
              >
                <RefreshCw className={`w-3.5 h-3.5 text-[#42d6a0] ${isReloadingIp ? 'animate-spin' : ''}`} />
                <span>{isReloadingIp ? 'Đang đổi...' : 'Đổi IP / Cổng'}</span>
              </button>

              {data?.vmId && (
                <button
                  type="button"
                  disabled={actionLoading}
                  onClick={() => handleVmAction('delete')}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-red-500/10 hover:bg-red-500/20 text-red-400 border border-red-500/30 text-xs font-medium transition-colors cursor-pointer disabled:opacity-50"
                  title="Xóa máy ảo riêng của IP này"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>Xóa VM</span>
                </button>
              )}
            </div>
          </div>

          {/* Honest VM Provisioning Failure or Active Installation Banner */}
          {data?.status === 'Failed' && data?.failureReason && (
            <div className="p-3.5 rounded-xl bg-red-500/10 border border-red-500/30 flex items-start gap-3">
              <ShieldAlert className="w-5 h-5 text-red-400 shrink-0 mt-0.5" />
              <div className="text-xs text-red-200/90 leading-relaxed space-y-1">
                <span className="font-bold text-red-400 block">
                  {data.oomDetected
                    ? `Máy ảo ${data.osName || activeOsId} dừng do hết RAM (OOM Killer)`
                    : `Không thể khởi tạo / khởi động máy ảo ${data.osName || activeOsId}`}
                </span>
                <p>{data.failureReason}</p>
                {data.remediation && (
                  <p className="text-amber-200/90 font-medium">Khắc phục: {data.remediation}</p>
                )}
              </div>
            </div>
          )}

          {data?.status === 'Installing' && data?.statusMessage && (
            <div className="p-3.5 rounded-xl bg-[#2f8bff]/10 border border-[#2f8bff]/30 flex items-start gap-3">
              <RefreshCw className="w-5 h-5 text-[#2f8bff] shrink-0 mt-0.5 animate-spin" />
              <div className="text-xs text-[#c7dcf7] leading-relaxed">
                <span className="font-bold text-[#2f8bff] block mb-0.5">
                  Đang cài đặt hệ điều hành thực tế ({data.osName || activeOsId})
                </span>
                {data.statusMessage}
              </div>
            </div>
          )}

          {/* Windows 7 Security Warning Banner (Section XII) */}
          {isWindows7 && (
            <div className="p-3.5 rounded-xl bg-amber-500/10 border border-amber-500/30 flex items-start gap-3">
              <ShieldAlert className="w-5 h-5 text-amber-400 shrink-0 mt-0.5" />
              <div className="text-xs text-amber-200/90 leading-relaxed">
                <span className="font-bold text-amber-400 block mb-0.5">
                  Cảnh báo bảo mật: Windows 7 đã kết thúc hỗ trợ (End of Support)
                </span>
                Microsoft đã ngừng cung cấp các bản vá bảo mật cho Windows 7. Máy ảo Windows 7 được cấu hình chuẩn phần cứng Legacy PC tương thích (SeaBIOS, ổ đĩa IDE, card mạng Intel e1000). Vui lòng không lưu trữ dữ liệu nhạy cảm.
              </div>
            </div>
          )}

          {/* Zero-Fake Network Commitment Banner */}
          <div className="p-3.5 rounded-xl bg-emerald-500/10 border border-emerald-500/30 flex items-start gap-3">
            <ShieldCheck className="w-5 h-5 text-emerald-400 shrink-0 mt-0.5" />
            <div className="text-xs text-emerald-200/90 leading-relaxed">
              <span className="font-bold text-emerald-400 block mb-0.5">
                Xác thực máy chủ thật — Cam kết 100% KHÔNG tạo IP giả mạo
              </span>
              {data?.networkNotice || (
                <>
                  Địa chỉ IPv4 hiển thị là địa chỉ Egress thực tế của máy chủ Cloud VPS{data?.ipAddress ? ` (${data.ipAddress})` : ''}. Bạn có thể điều khiển qua <strong>QEMU Framebuffer</strong> hoặc <strong>Cloud Web Shell</strong> bên dưới.
                </>
              )}
            </div>
          </div>

          {/* Loading or Error State */}
          {loading && !data && (
            <div className="flex flex-col items-center justify-center py-10 gap-3">
              <RefreshCw className="w-7 h-7 text-[#2f8bff] animate-spin" />
              <p className="text-sm font-medium text-[#8a99ad]">
                Đang nạp thông tin máy ảo...
              </p>
            </div>
          )}

          {error && !data && (
            <div className="text-center py-6">
              <p className="text-sm text-red-400 mb-3">{error}</p>
              <button
                type="button"
                onClick={fetchConnection}
                className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold rounded-lg bg-[#2f8bff] text-white hover:bg-[#2573d9] transition-colors"
              >
                <RefreshCw className="w-4 h-4" />
                Thử lại
              </button>
            </div>
          )}

          {/* Unallocated IP State (1 IP / 1 Dedicated VM) */}
          {data && data.hasMachine === false && (
            <div className="p-5 rounded-xl bg-[#070b14] border border-[#2f8bff]/40 space-y-4">
              <div className="space-y-1">
                <h4 className="text-sm font-bold text-white">
                  IP của bạn ({data.clientIp || data.ipQuota?.clientIp || 'Unknown'}) chưa có máy ảo riêng (0/1)
                </h4>
                <p className="text-xs text-[#8a99ad]">
                  Mỗi địa chỉ IP được cấp <strong>1 máy ảo hoàn toàn riêng biệt</strong> (không dùng chung màn hình, tệp hay âm thanh với IP khác). Hãy khởi tạo máy riêng cho IP của bạn ngay:
                </p>
              </div>
              <div className="flex flex-wrap gap-2.5">
                <button
                  type="button"
                  disabled={actionLoading}
                  onClick={handleProvisionDedicatedDebian}
                  className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-[#2f8bff] hover:bg-[#2573d9] text-white text-xs font-semibold transition-colors cursor-pointer disabled:opacity-50"
                >
                  <Server className="w-4 h-4" />
                  {actionLoading ? 'Đang khởi tạo...' : 'Khởi tạo Debian 12 riêng (noVNC + Audio)'}
                </button>
                <button
                  type="button"
                  disabled={actionLoading}
                  onClick={() => setIsCreateModalOpen(true)}
                  className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-[#1e2a44] hover:bg-[#2a3b60] text-white text-xs font-semibold transition-colors cursor-pointer"
                >
                  <Plus className="w-4 h-4" />
                  Chọn Windows 10 / Windows 7
                </button>
              </div>
            </div>
          )}

          {/* 3 Main Connection Fields & Metrics Section */}
          {data && data.hasMachine !== false && (
            <div className="space-y-6">
              {/* PRIMARY PUBLIC IP:PORT TO CONNECT */}
              <div className="p-4 bg-gradient-to-r from-[#2f8bff]/15 via-[#2f8bff]/10 to-[#42d6a0]/10 border-2 border-[#2f8bff]/40 rounded-xl space-y-2.5 shadow-xl shadow-[#2f8bff]/5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="text-xs sm:text-sm font-bold tracking-wider text-white uppercase flex items-center gap-1.5">
                      <Network className="w-4 h-4 text-[#2f8bff]" />
                      PUBLIC IP:PORT TO CONNECT (ĐỊA CHỈ IP:PORT CÔNG KHAI KẾT NỐI)
                    </span>
                    <span className="px-2 py-0.5 rounded text-[10px] font-mono font-bold bg-[#42d6a0]/20 text-[#42d6a0] border border-[#42d6a0]/40">
                      CÔNG KHAI (PUBLIC)
                    </span>
                  </div>
                  {copiedField === 'endpoint' && (
                    <span className="text-xs font-medium text-[#42d6a0] flex items-center gap-1 font-mono">
                      <Check className="w-3.5 h-3.5" />
                      Đã sao chép IP:PORT
                    </span>
                  )}
                </div>

                <div className="flex items-center gap-2">
                  <input
                    id="field-endpoint"
                    type="text"
                    readOnly
                    value={
                      data.status === 'Stopped'
                        ? 'Stopped (Nhấn Bật máy để cấp phát IP:Port)'
                        : `${data.ipAddress}:${data.port || 3389}`
                    }
                    className="flex-1 bg-[#070b14] border border-[#2f8bff]/50 rounded-lg px-4 py-3 text-base sm:text-lg font-mono font-bold text-[#42d6a0] tracking-wider focus:outline-none focus:border-[#42d6a0]"
                  />
                  <button
                    type="button"
                    onClick={() => handleCopy('endpoint', `${data.ipAddress}:${data.port || 3389}`)}
                    aria-label="Sao chép Public IP:Port"
                    className="flex items-center justify-center gap-1.5 px-4 py-3 rounded-lg bg-[#2f8bff] hover:bg-[#2573d9] text-white font-semibold text-xs transition-colors shadow-md shadow-[#2f8bff]/20 shrink-0 cursor-pointer"
                  >
                    {copiedField === 'endpoint' ? (
                      <>
                        <Check className="w-4 h-4 text-white" />
                        <span>Đã chép</span>
                      </>
                    ) : (
                      <>
                        <Copy className="w-4 h-4" />
                        <span>Sao chép IP:PORT</span>
                      </>
                    )}
                  </button>

                  <button
                    type="button"
                    disabled={isReloadingIp || actionLoading}
                    onClick={() => handleReloadIp(false)}
                    aria-label="Tải lại IP và đổi cổng kết nối"
                    title="Tải lại IP và cấp phát cổng kết nối mới nếu không thể truy cập"
                    className="flex items-center justify-center gap-1.5 px-4 py-3 rounded-lg bg-[#070b14] hover:bg-[#1e2a44] text-[#42d6a0] hover:text-white border border-[#42d6a0]/40 font-semibold text-xs transition-colors shadow-md shadow-[#42d6a0]/10 shrink-0 cursor-pointer disabled:opacity-50"
                  >
                    <RefreshCw className={`w-4 h-4 text-[#42d6a0] ${isReloadingIp ? 'animate-spin' : ''}`} />
                    <span>{isReloadingIp ? 'Đang cấp IP mới...' : 'Tải lại IP (Reload IP)'}</span>
                  </button>
                </div>

                {reloadSuccessMsg && (
                  <div className="p-3 rounded-lg bg-[#42d6a0]/15 border border-[#42d6a0]/50 text-white text-xs flex items-center justify-between gap-2">
                    <span className="flex items-center gap-2 font-mono text-[#42d6a0] font-bold">
                      <CheckCircle2 className="w-4 h-4 shrink-0 text-[#42d6a0]" />
                      {reloadSuccessMsg}
                    </span>
                    <button
                      type="button"
                      onClick={() => handleCopy('endpoint', `${data.ipAddress}:${data.port || 3389}`)}
                      className="px-2.5 py-1 rounded bg-[#42d6a0] text-[#070b14] font-bold text-[11px] hover:bg-[#38b98b] transition-colors"
                    >
                      Sao chép ngay
                    </button>
                  </div>
                )}

                {reloadNoticeMsg && (
                  <div className="p-3 rounded-lg bg-amber-500/15 border border-amber-500/40 text-amber-200 text-xs flex items-center justify-between gap-2">
                    <span className="flex items-center gap-2 font-medium">
                      <AlertTriangle className="w-4 h-4 shrink-0 text-amber-400" />
                      {reloadNoticeMsg}
                    </span>
                  </div>
                )}

                {reloadErrorMsg && (
                  <div className="p-3 rounded-lg bg-red-500/15 border border-red-500/40 text-red-200 text-xs flex items-center gap-2">
                    <ShieldAlert className="w-4 h-4 shrink-0 text-red-400" />
                    <span>{reloadErrorMsg}</span>
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#8a99ad] pt-1">
                  <span>Dùng cho Remote Desktop (mstsc), RemoteApp hoặc RDP Client:</span>
                  <div className="flex items-center gap-1.5 font-mono">
                    <span className="text-white/60">Lệnh kết nối:</span>
                    <span className="text-[#2f8bff] font-semibold bg-[#070b14] px-2 py-0.5 rounded border border-[#1e2a44]">
                      mstsc /v:{data.ipAddress}:{data.port || 3389}
                    </span>
                  </div>
                </div>

                {/* Backup Plan: noVNC Web Console & Failover Provider */}
                <div className="p-3 rounded-lg bg-[#070b14] border border-[#1e2a44] flex flex-wrap items-center justify-between gap-2.5 text-xs">
                  <div className="space-y-0.5">
                    <div className="flex items-center gap-2 font-semibold text-white">
                      <span>Phương án dự phòng (noVNC &amp; Backup IP)</span>
                      <span className="px-1.5 py-0.5 rounded text-[10px] font-mono bg-[#1e2a44] text-[#42d6a0]">
                        {data.ipProvider === 'host-egress'
                          ? 'Host Egress Backup'
                          : data.isBackupProvider
                          ? `Backup: ${data.ipProvider}`
                          : data.ipProvider || 'bore.pub:7835'}
                      </span>
                    </div>
                    <p className="text-[11px] text-[#8a99ad]">
                      {data.ipQuota
                        ? `IP ${data.ipQuota.clientIp}: đang dùng ${data.ipQuota.activeCount}/${data.ipQuota.maxMachines} máy ảo riêng (chỉ dùng 1 máy cho tới khi xóa). `
                        : ''}
                      Mở trực tiếp qua <code className="font-mono text-white">/novnc.html</code> (HTTPS) hoặc đổi sang IP dự phòng:
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <a
                      href={data.novncUrl || `/novnc.html?vmId=${encodeURIComponent(data.vmId || '')}`}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#42d6a0]/15 hover:bg-[#42d6a0]/25 text-[#42d6a0] border border-[#42d6a0]/40 text-[11px] font-semibold transition-colors whitespace-nowrap shrink-0"
                    >
                      Mở noVNC (.html)
                    </a>
                    <button
                      type="button"
                      disabled={isReloadingIp || actionLoading}
                      onClick={() => handleReloadIp(true)}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-[#2f8bff]/15 hover:bg-[#2f8bff]/25 text-[#2f8bff] border border-[#2f8bff]/40 text-[11px] font-semibold transition-colors cursor-pointer disabled:opacity-50"
                      title="Chủ động chuyển sang nhà cung cấp Relay dự phòng hoặc IP Egress thật"
                    >
                      <RefreshCw className={`w-3.5 h-3.5 ${isReloadingIp ? 'animate-spin' : ''}`} />
                      <span>Chuyển Backup IP</span>
                    </button>
                  </div>
                </div>

                {/* Windows App Troubleshooting / Active Status Callout */}
                {data.status === 'Stopped' ? (
                  <div className="mt-2.5 p-3 rounded-lg bg-amber-500/10 border border-amber-500/30 flex flex-wrap items-center justify-between gap-2 text-xs">
                    <div className="flex items-center gap-2">
                      <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />
                      <span className="text-amber-200/90 text-[11px] sm:text-xs">
                        <strong>Máy ảo đang tạm dừng (Stopped):</strong> Cổng Public Relay cũ không còn hoạt động. Hãy nhấn <strong>Bật máy</strong> ở góc trên để khởi động lại QEMU và mở cổng kết nối mới.
                      </span>
                    </div>
                  </div>
                ) : (isWindows7 || isWindows10) && !data.isVerified ? (
                  <div className="mt-2.5 p-3 rounded-lg bg-[#2f8bff]/10 border border-[#2f8bff]/30 flex flex-wrap items-center justify-between gap-2 text-xs">
                    <div className="flex items-center gap-2">
                      <RefreshCw className="w-4 h-4 text-[#2f8bff] shrink-0 animate-spin" />
                      <span className="text-[#c7dcf7] text-[11px] sm:text-xs">
                        <strong>Windows đang cài đặt trên QEMU:</strong> Trong khi trình cài đặt Windows chạy, dịch vụ RDP bên trong VM chưa mở (nên <code>mstsc /v:{data.ipAddress}:{data.port || 3389}</code> sẽ chưa kết nối được). Hãy điều khiển trực tiếp qua <strong>Màn hình tương tác QEMU Framebuffer</strong> ngay bên dưới!
                      </span>
                    </div>
                  </div>
                ) : data.directTcpBlocked ? (
                  <div className="mt-2.5 p-3 rounded-lg bg-amber-500/10 border border-amber-500/30 flex flex-wrap items-center justify-between gap-2 text-xs">
                    <div className="flex items-center gap-2">
                      <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />
                      <span className="text-amber-200/90 text-[11px] sm:text-xs">
                        <strong>Không thể kết nối bằng Window App / mstsc?</strong> Tường lửa hạ tầng Cloud chặn cổng TCP 3389 trực tiếp từ bên ngoài.
                      </span>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setIsTroubleshootModalOpen(true)}
                        className="px-2.5 py-1 rounded bg-amber-500/20 hover:bg-amber-500/30 text-amber-300 border border-amber-500/40 text-[11px] font-semibold transition-colors cursor-pointer"
                      >
                        Tại sao & Cách kết nối
                      </button>
                      <button
                        type="button"
                        onClick={() => document.getElementById('cloud-web-shell')?.scrollIntoView({ behavior: 'smooth' })}
                        className="px-2.5 py-1 rounded bg-[#42d6a0]/20 hover:bg-[#42d6a0]/30 text-[#42d6a0] border border-[#42d6a0]/40 text-[11px] font-semibold transition-colors cursor-pointer"
                      >
                        Mở Web Shell ngay
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="mt-2.5 p-3 rounded-lg bg-emerald-500/10 border border-emerald-500/30 flex flex-wrap items-center justify-between gap-2 text-xs">
                    <div className="flex items-center gap-2">
                      <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                      <span className="text-emerald-200/90 text-[11px] sm:text-xs">
                        <strong>Đã kích hoạt Public TCP Relay:</strong> Bạn có thể sao chép địa chỉ <strong>{data.ipAddress}:{data.port || 3389}</strong> và kết nối trực tiếp trên Windows App (mstsc)!
                      </span>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => handleCopy('endpoint', `${data.ipAddress}:${data.port || 3389}`)}
                        className="px-2.5 py-1 rounded bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-300 border border-emerald-500/40 text-[11px] font-semibold transition-colors cursor-pointer"
                      >
                        {copiedField === 'endpoint' ? 'Đã chép IP:PORT' : 'Chép IP:PORT để kết nối'}
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {/* 3 Detailed Connection Fields: IP ONLY, USERNAME, PASSWORD */}
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                {/* Field 1: IP ADDRESS */}
                <div className="space-y-1.5 bg-[#070b14] p-3 rounded-lg border border-[#1e2a44]">
                  <div className="flex items-center justify-between">
                    <label
                      htmlFor="field-ip"
                      className="text-xs font-semibold tracking-wider text-[#8a99ad] uppercase"
                    >
                      IP ADDRESS
                    </label>
                    {copiedField === 'ip' && (
                      <span className="text-xs font-medium text-[#42d6a0] flex items-center gap-1">
                        <Check className="w-3 h-3" /> Đã chép
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-2">
                    <input
                      id="field-ip"
                      type="text"
                      readOnly
                      value={data.ipAddress}
                      className="flex-1 bg-[#0a101d] border border-[#1e2a44] rounded px-3 py-2 text-xs font-mono text-white focus:outline-none focus:border-[#2f8bff]"
                    />
                    <button
                      type="button"
                      onClick={() => handleCopy('ip', data.ipAddress)}
                      aria-label="Sao chép địa chỉ IP"
                      className="p-2 rounded border border-[#1e2a44] bg-[#0a101d] text-white hover:border-[#2f8bff] hover:text-[#2f8bff] transition-colors"
                    >
                      {copiedField === 'ip' ? (
                        <Check className="w-4 h-4 text-[#42d6a0]" />
                      ) : (
                        <Copy className="w-4 h-4" />
                      )}
                    </button>
                  </div>
                </div>

                {/* Field 2: USERNAME */}
                <div className="space-y-1.5 bg-[#070b14] p-3 rounded-lg border border-[#1e2a44]">
                  <div className="flex items-center justify-between">
                    <label
                      htmlFor="field-username"
                      className="text-xs font-semibold tracking-wider text-[#8a99ad] uppercase"
                    >
                      USERNAME
                    </label>
                    {copiedField === 'username' && (
                      <span className="text-xs font-medium text-[#42d6a0] flex items-center gap-1">
                        <Check className="w-3 h-3" /> Đã chép
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-2">
                    <input
                      id="field-username"
                      type="text"
                      readOnly
                      value={data.username}
                      className="flex-1 bg-[#0a101d] border border-[#1e2a44] rounded px-3 py-2 text-xs font-mono text-white focus:outline-none focus:border-[#2f8bff]"
                    />
                    <button
                      type="button"
                      onClick={() => handleCopy('username', data.username)}
                      aria-label="Sao chép tài khoản"
                      className="p-2 rounded border border-[#1e2a44] bg-[#0a101d] text-white hover:border-[#2f8bff] hover:text-[#2f8bff] transition-colors"
                    >
                      {copiedField === 'username' ? (
                        <Check className="w-4 h-4 text-[#42d6a0]" />
                      ) : (
                        <Copy className="w-4 h-4" />
                      )}
                    </button>
                  </div>
                </div>

                {/* Field 3: PASSWORD */}
                <div className="space-y-1.5 bg-[#070b14] p-3 rounded-lg border border-[#1e2a44]">
                  <div className="flex items-center justify-between">
                    <label
                      htmlFor="field-password"
                      className="text-xs font-semibold tracking-wider text-[#8a99ad] uppercase"
                    >
                      PASSWORD
                    </label>
                    {copiedField === 'password' && (
                      <span className="text-xs font-medium text-[#42d6a0] flex items-center gap-1">
                        <Check className="w-3 h-3" /> Đã chép
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-2">
                    <div className="relative flex-1 flex items-center">
                      <input
                        id="field-password"
                        type={showPassword ? 'text' : 'password'}
                        readOnly
                        value={data.password}
                        className="w-full bg-[#0a101d] border border-[#1e2a44] rounded pl-3 pr-8 py-2 text-xs font-mono text-white focus:outline-none focus:border-[#2f8bff]"
                      />
                      <button
                        type="button"
                        onClick={() => setShowPassword(!showPassword)}
                        aria-label={showPassword ? 'Ẩn mật khẩu' : 'Hiện mật khẩu'}
                        className="absolute right-2 p-1 text-[#8a99ad] hover:text-white transition-colors"
                      >
                        {showPassword ? (
                          <EyeOff className="w-3.5 h-3.5" />
                        ) : (
                          <Eye className="w-3.5 h-3.5" />
                        )}
                      </button>
                    </div>
                    <button
                      type="button"
                      onClick={() => handleCopy('password', data.password)}
                      aria-label="Sao chép mật khẩu"
                      className="p-2 rounded border border-[#1e2a44] bg-[#0a101d] text-white hover:border-[#2f8bff] hover:text-[#2f8bff] transition-colors"
                    >
                      {copiedField === 'password' ? (
                        <Check className="w-4 h-4 text-[#42d6a0]" />
                      ) : (
                        <Copy className="w-4 h-4" />
                      )}
                    </button>
                  </div>
                </div>
              </div>

              {/* Real-time vCPU & Memory Recharts Component (Embedded inside Connection Card) */}
              <VmMetricsChart
                vmId={data?.vmId}
                vmName={currentVm?.name || data?.osName}
                cores={currentVm?.cores || 2}
                memoryMb={currentVm?.memoryMb || 2048}
              />

              {/* Extra RDP & Host Details */}
              <div className="pt-2 flex items-center justify-between gap-3 flex-wrap border-t border-[#1e2a44]/60 text-xs">
                <div className="flex items-center gap-2 text-[#8a99ad]">
                  <Globe className="w-4 h-4 text-[#2f8bff]" />
                  <span>Ingress Domain:</span>
                  <span className="font-mono text-white text-[11px]">
                    {data.ingressHost || window.location.host}
                  </span>
                </div>

                <a
                  href="/api/v1/rdp-download"
                  download
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#070b14] hover:bg-[#1e2a44] text-[#8a99ad] hover:text-white border border-[#1e2a44] hover:border-[#2f8bff] font-medium transition-colors"
                >
                  <Download className="w-3.5 h-3.5 text-[#2f8bff]" />
                  Tải file cấu hình RDP (.rdp)
                </a>
              </div>
            </div>
          )}
        </section>

        {/* Real VM Live Framebuffer Display & Quick Input */}
        <VmDisplayViewer
          vmId={data?.vmId}
          vmName={currentVm?.name || data?.osName}
          osId={data?.osId}
          status={data?.status}
          lifecycleState={data?.lifecycleState}
          statusMessage={data?.statusMessage}
        />

        {/* File Upload & Execution Manager (2 Modes: Upload to Folder & Auto-Install .exe) */}
        <FileUploadManager vmId={data?.vmId} />

        {/* Real Cloud Web Terminal / Interactive Shell */}
        <CloudWebTerminal />

        {/* Upgraded Server Logs Terminal (Section X) */}
        <ServerLogsTerminal />

        {/* Modal for Creating VM */}
        <CreateVmModal
          isOpen={isCreateModalOpen}
          onClose={() => setIsCreateModalOpen(false)}
          osList={osList}
          initialOs={selectedOsFilter}
          onVmCreated={() => {
            fetchVms();
            fetchConnection();
          }}
        />

        {/* Modal for Windows App Troubleshooting */}
        <WindowsAppTroubleshootModal
          isOpen={isTroubleshootModalOpen}
          onClose={() => setIsTroubleshootModalOpen(false)}
          publicIp={data?.ipAddress || ''}
          port={data?.port || 3389}
        />

        {/* Minimal Footer */}
        <footer className="pt-4 text-center text-xs text-[#8a99ad]/70">
          <p>© {new Date().getFullYear()} Moon Studio. All rights reserved.</p>
        </footer>
      </div>
    </main>
  );
}
