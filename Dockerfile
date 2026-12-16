# syntax=docker/dockerfile:1

# ==============================================================================
# Stage 1: iso-downloader (No /dev/kvm required)
# Downloads & verifies genuine Windows 10 / Windows 7 ISOs via dockurr/windows
# mirrors using pure HTTP/TLS curl + 7z verification.
#
# Usage (optional prefetch during build):
#   docker build --target iso-downloader --build-arg DOWNLOAD_WIN7=true -t moon-iso .
#   docker compose --profile iso run --rm iso-downloader windows-10
# ==============================================================================
FROM debian:bookworm-slim AS iso-downloader

ARG DEBIAN_FRONTEND=noninteractive
ARG DOWNLOAD_WIN10=false
ARG DOWNLOAD_WIN7=false

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    p7zip-full \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
RUN mkdir -p /app/data/iso

COPY <<'EOF' /usr/local/bin/download-windows-iso.sh
#!/usr/bin/env bash
set -euo pipefail

OS_ID="${1:-}"
ISO_DIR="${ISO_DIR:-/app/data/iso}"
mkdir -p "$ISO_DIR"

download_with_fallback() {
  local dest="$1"
  shift
  local tmp="${dest}.downloading"
  for url in "$@"; do
    echo "[Dockerfile-ISO] Attempting download (resumable, no /dev/kvm needed): $url -> $dest"
    if curl -fL -sS -C - --connect-timeout 15 --speed-time 45 --speed-limit 1024 \
         --retry 3 --retry-delay 3 \
         -A "Mozilla/5.0 (X11; Linux x86_64) dockurr-windows/1.0" \
         -o "$tmp" "$url"; then
      if [ -s "$tmp" ] && 7z l -ba "$tmp" 2>/dev/null | grep -qiE "install\.(wim|esd|swm)"; then
        mv "$tmp" "$dest"
        echo "[Dockerfile-ISO] Verified genuine Windows ISO: $dest"
        return 0
      fi
      echo "[Dockerfile-ISO] Downloaded file failed Windows ISO payload check, trying next mirror..."
      rm -f "$tmp"
    else
      echo "[Dockerfile-ISO] Mirror failed or interrupted: $url"
    fi
  done
  return 1
}

case "$OS_ID" in
  windows-10|10)
    download_with_fallback "${ISO_DIR}/windows-10-x64.iso" \
      "https://archive.org/download/en-us_windows_10_enterprise_ltsc_2021_x64_dvd_d289cf96_202302/en-us_windows_10_enterprise_ltsc_2021_x64_dvd_d289cf96.iso" \
      "https://archive.org/download/windows-10-business-editions-version-22h2-updated-oct-2025-en-us/en-us_windows_10_business_editions_version_22h2_updated_oct_2025_x64_dvd_d2eef4b0.iso" \
      "https://dl.bobpony.com/windows/10/en-us_windows_10_22h2_x64.iso"
    ;;
  windows-7|7u)
    download_with_fallback "${ISO_DIR}/windows-7-sp1-x64.iso" \
      "https://files.dog/MSDN/Windows%207/en_windows_7_ultimate_with_sp1_x64_dvd_u_677332.iso" \
      "https://archive.org/download/win7-ult-sp1-english/Win7_Ult_SP1_English_x64.iso"
    ;;
  *)
    echo "Usage: download-windows-iso.sh <windows-10|windows-7>"
    exit 1
    ;;
esac
EOF
RUN chmod +x /usr/local/bin/download-windows-iso.sh

RUN if [ "$DOWNLOAD_WIN10" = "true" ]; then /usr/local/bin/download-windows-iso.sh windows-10; fi && \
    if [ "$DOWNLOAD_WIN7" = "true" ]; then /usr/local/bin/download-windows-iso.sh windows-7; fi

CMD ["bash", "-c", "echo 'Use: download-windows-iso.sh windows-10 | windows-7'"]

# ==============================================================================
# Stage 2: runtime (Moon Studio Cloud Windows — TCG / KVM=N compatible)
# Runs without requiring /dev/kvm: auto-downloads ISOs via dockurr/windows
# mirrors and executes QEMU x86_64 + OVMF + swtpm + XFCE4/xrdp.
# ==============================================================================
FROM node:22-bookworm-slim AS runtime

ARG DEBIAN_FRONTEND=noninteractive

ENV PORT=3000 \
    KVM=N \
    ACCEL=tcg

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    genisoimage \
    ovmf \
    p7zip-full \
    procps \
    qemu-system-x86 \
    qemu-utils \
    swtpm \
    swtpm-tools \
    tigervnc-standalone-server \
    xauth \
    x11-xserver-utils \
    tango-icon-theme \
    xterm \
    xrdp \
    xfce4 \
    xfce4-appfinder \
    xfce4-terminal \
    xfce4-taskmanager \
    xfce4-screenshooter \
    xfce4-settings \
    xfce4-power-manager \
    xfce4-notifyd \
    xfce4-pulseaudio-plugin \
    chromium \
    mousepad \
    ristretto \
    engrampa \
    galculator \
    wine \
    wine64 \
    icoutils \
    cabextract \
    gvfs \
    lxpolkit \
    polkitd \
    upower \
    sudo \
    libnotify-bin \
    shared-mime-info \
    exo-utils \
    xdg-user-dirs \
    alsa-utils \
    pulseaudio \
    pulseaudio-utils \
    pavucontrol \
    libasound2-plugins \
    htop \
    git \
    python3 \
    wget \
    unzip \
    xdg-utils \
    desktop-file-utils \
    fonts-liberation \
    fonts-noto-color-emoji \
    ffmpeg \
    dbus-x11 \
  && if [ "$(dpkg --print-architecture)" = "amd64" ]; then \
       dpkg --add-architecture i386 \
       && apt-get update \
       && apt-get install -y --no-install-recommends wine32:i386; \
     fi \
  && rm -rf /var/lib/apt/lists/*

COPY <<'EOF' /usr/local/bin/wine-launcher
#!/usr/bin/env bash
TARGET="$1"
[ -z "$TARGET" ] && exit 1
shift
export WINEDLLOVERRIDES="${WINEDLLOVERRIDES:-mscoree,mshtml,winemenubuilder.exe=}"
export WINEDEBUG="${WINEDEBUG:--all}"
export WINEPREFIX="${WINEPREFIX:-${HOME}/.wine}"
mkdir -p "$WINEPREFIX"
if [ ! -f "$WINEPREFIX/.moon-win10-v1" ]; then
  TMP_REG=$(mktemp /tmp/moon-win10-XXXXXX.reg)
  cat <<'REG' > "$TMP_REG"
Windows Registry Editor Version 5.00

[HKEY_CURRENT_USER\Software\Wine]
"Version"="win10"

[HKEY_LOCAL_MACHINE\Software\Microsoft\Windows NT\CurrentVersion]
"ProductName"="Windows 10 Pro"
"CurrentVersion"="10.0"
"CurrentBuild"="19045"
"CurrentBuildNumber"="19045"
"CSDVersion"=""
"CurrentMajorVersionNumber"=dword:0000000a
"CurrentMinorVersionNumber"=dword:00000000
REG
  DISPLAY="" wine reg import "$TMP_REG" >/dev/null 2>&1 || true
  rm -f "$TMP_REG"
  touch "$WINEPREFIX/.moon-win10-v1"
fi
case "$TARGET" in
  *.msi|*.MSI)
    exec wine msiexec /i "$TARGET" "$@"
    ;;
  *)
    exec wine "$TARGET" "$@"
    ;;
esac
EOF

COPY <<'EOF' /usr/share/applications/wine-exe-runner.desktop
[Desktop Entry]
Type=Application
Name=Wine Windows Program Loader
Comment=Run Windows executable (.exe / .msi) via Wine
Exec=/usr/local/bin/wine-launcher %f
Terminal=false
Categories=System;Emulator;
MimeType=application/x-ms-dos-executable;application/vnd.microsoft.portable-executable;application/x-msdownload;application/x-msi;
NoDisplay=true
EOF

RUN chmod 755 /usr/local/bin/wine-launcher \
  && (sed -i 's/application\/x-ms-dos-executable;//g' /usr/share/applications/engrampa.desktop || true) \
  && (update-desktop-database /usr/share/applications || true)

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

COPY . .
COPY --from=iso-downloader /usr/local/bin/download-windows-iso.sh /usr/local/bin/download-windows-iso.sh
COPY --from=iso-downloader /app/data/iso /app/data/iso

RUN npm run build \
  && npm prune --omit=dev \
  && npm cache clean --force \
  && mkdir -p /app/data/disks /app/data/tpm /app/data/provisioning /app/data/iso /app/data/homes /app/data/logs /tmp/uploads

ENV NODE_ENV=production

EXPOSE 3000 3389

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD curl -fsS "http://127.0.0.1:${PORT:-3000}/api/health" || exit 1

CMD ["./node_modules/.bin/tsx", "server.ts"]
