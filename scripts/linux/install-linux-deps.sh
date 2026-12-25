#!/usr/bin/env bash
# Install Linux desktop & Computer Use prerequisites for DeepSeek Harness — Linux Edition.
# Supports Debian/Ubuntu (apt), Fedora/RHEL (dnf), and Arch Linux (pacman).
set -euo pipefail

if command -v apt-get >/dev/null 2>&1; then
  echo "[dsh-linux] Installing prerequisites via apt-get..."
  sudo apt-get update
  sudo apt-get install -y     python3 python3-gi python3-pil     gir1.2-gtk-3.0 gir1.2-wnck-3.0 gir1.2-atspi-2.0     at-spi2-core xdotool xclip libxext6 libxtst6
elif command -v dnf >/dev/null 2>&1; then
  echo "[dsh-linux] Installing prerequisites via dnf..."
  sudo dnf install -y     python3 python3-gobject python3-pillow     gtk3 libwnck3 at-spi2-core xdotool xclip libXext libXtst
elif command -v pacman >/dev/null 2>&1; then
  echo "[dsh-linux] Installing prerequisites via pacman..."
  sudo pacman -S --needed --noconfirm     python python-gobject python-pillow     gtk3 libwnck3 at-spi2-core xdotool xclip libxext libxtst
else
  echo "[dsh-linux] Unsupported package manager. Please install Python 3, PyGObject, Pillow, GTK3, libwnck3, at-spi2-core, xdotool, xclip, libXext, and libXtst manually." >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
HELPER="$REPO_ROOT/packages/computer-use/cua-linux/bin/dsh-cua-linux-helper"
if [[ -x "$HELPER" ]]; then
  echo "[dsh-linux] Verifying Linux Computer Use helper environment..."
  python3 "$HELPER" --check
fi

# Build the optional zero-overhead native C Linux subprocess launcher (~50-110 ms saved/spawn)
if command -v node >/dev/null 2>&1 && [[ -f "packages/subprocess/subprocess-local/scripts/build-linux-exec.mjs" ]]; then
  echo "[dsh-linux] Compiling native Linux subprocess launcher (dsh-subprocess-exec)..."
  node packages/subprocess/subprocess-local/scripts/build-linux-exec.mjs || true
fi
