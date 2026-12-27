# `@deepseek-ai/dsh-cua-linux`

Native **Linux X11 + AT-SPI2 Computer Use provider** for DeepSeek Harness (`@deepseek-ai/dsh-cua`), built directly into the monorepo alongside `cua-macos` and `cua-windows`.

## Highlights

- **Full Native UI Integration:** Unlocks `Plugins -> Computer use`, system permission badges, per-app consent dialogs with Freedesktop PNG icons, live Session Panel activity, and the full `cua` PTC object API on Linux.
- **Fast In-Process X11 MIT-SHM Capture (`libXext.so.6`):** Captures window regions directly via shared memory with automatic fallback to `Gdk.pixbuf_get_from_window`.
- **Fast In-Process XTest Input (`libXtst.so.6`):** Dispatches mouse moves, clicks, multi-step drags, and scroll events without spawning `xdotool` subprocesses (automatic `xdotool` fallback when unavailable).
- **Vision-Grid Snapping & Lossless WebP:** Optional 42 px vision-patch grid snapping (`snapVisionGrid`) and lossless WebP encoding (`imageFormat: 'webp'`) with automatic pixel-exact native coordinate conversion.
- **Perceptual dHash Deduplication & AX-Tree Cap:** Optional 64-bit dHash screenshot deduplication (masking panel clock strips) and KV-cache-safe AT-SPI2 byte cap (`maxAccessibilityBytes`).
- **Multi-Action PTC Batching Guidance:** Instructs agents to batch deterministic click/type/key chains in a single PTC turn before verification.

## System Prerequisites

Run `scripts/linux/install-linux-deps.sh` or install:
- **Ubuntu / Debian:** `python3 python3-gi python3-pil gir1.2-gtk-3.0 gir1.2-wnck-3.0 gir1.2-atspi-2.0 at-spi2-core xdotool xclip`
- **Fedora:** `python3 python3-gobject python3-pillow gtk3 libwnck3 at-spi2-core xdotool xclip`
- **Arch Linux:** `python python-gobject python-pillow gtk3 libwnck3 at-spi2-core xdotool xclip`

Verify your desktop setup at any time:
```bash
python3 packages/computer-use/cua-linux/bin/dsh-cua-linux-helper --check
```
