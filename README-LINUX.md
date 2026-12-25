# DeepSeek Harness — Linux Edition Guide (`v0.4.0-alpha.1-linux.2`)

Complete architecture, installation, performance tuning, and operations guide for running **DeepSeek Harness** natively on Linux desktops, workstations, and headless servers.

> This fork tracks upstream [`deepseek-ai/deepseek-harness`](https://github.com/deepseek-ai/deepseek-harness) (`dsh-v0.4.0-alpha.1`, commit `e018ed8b99`) under the MIT License and adds native Linux Computer Use, low-latency Linux subprocess execution, KV-cache-safe 1M-context/128-agent orchestration, and Linux reliability fixes.

---

## 1. What's New in `v0.4.0-alpha.1-linux.2`

| Category | Improvement | Impact |
|---|---|---|
| **Linux Subprocess Speed (`#15978`)** | Tiny zero-dependency POSIX C11 one-shot launcher (`packages/subprocess/subprocess-local/native/dsh-subprocess-exec.c`, compiled to `lib/dsh-subprocess-exec` on Linux with automatic fallback to `runner.js`) | Eliminates per-spawn Node.js + `koffi` startup inside `systemd-run --user --scope` (**~50–110 ms saved on every `bash`/`grep`/`glob` call**; disable with `DSH_SUBPROCESS_NATIVE_EXEC=0`) |
| **Linux Signal Hygiene (`#16300`)** | Resets `SIGPIPE` & `SIGXFSZ` from Node's `SIG_IGN` back to `SIG_DFL` before `execve` (in both `dsh-subprocess-exec` and `linux-execve.ts`, restoring handlers on `execve` error) | Fixes `Broken pipe` stderr noise and restores exact POSIX `PIPESTATUS=141` on piped shell commands (`cmd \| head`, `grep -q`) |
| **Parallel Read-Only Tools (`#10832`)** | Declares `isConcurrencySafe` on `str_replace_editor` (`command === 'view'`) and `lsp` (`goToDefinition`, `findReferences`, `goToImplementation`, `hover`) alongside `read`, `read_image`, `glob`, and `grep` | Concurrent execution for multi-file inspection and LSP navigation turns while keeping writes/edits strictly exclusive |
| **Dual PTC Reminder Dedup (`#16387`)** | Coalesces coexisting `run_code` + `cua_run_code` `ptc-mode` state-reset `<system-reminder>` messages within the same `agent/pre-step` into a single reminder and synchronizes commit clearing across both registries | Eliminates duplicate `<system-reminder>` bloat and preserves KV-cache prefix stability when general PTC and CUA PTC run together |
| **Unread Tool-Result Guard (`#16497`)** | Adds `pruneSession(session, { keepUnread: true })` and enables it during step-boundary `compactPressure()` (while preserving full pruning on emergency `context-overflow`) | Prevents pressure pruning from silently truncating fresh unread tool results before the model has seen them |
| **Split UDS Control-RPC Pool** | Automatically routes short UDS control RPCs (`/v1/sessions/warm`, `/v1/files`, `/health`, `/count_tokens`, `/v1/models`) to a lazy compact `connections: 24` (`DSH_HTTP_UDS_CONTROL_CONNECTIONS`) pool while keeping `connections: 256` for SSE streams | Avoids 256-socket UDS connection storms on control bursts (**2.6×–7.3× lower control-RPC p50 latency**) |
| **Ultra-Fast Local CUA Capture** | Adds `png0` (`compress_level=0`, 100% lossless zero-deflate) and `jpeg` (`jpegQuality` / `DSH_CUA_JPEG_QUALITY`, default `85`) to `dsh-cua-linux-helper` & `@deepseek-ai/dsh-cua-linux` alongside `png` (`c1`) and lossless `webp` | Cuts 1080p screenshot encoding from ~70 ms (`png`) / ~214 ms (`webp`) down to **~10–20 ms** on local UDS/tmpfs rigs |

---

## 2. Core Linux Capabilities (from `linux.1` + `linux.2`)

- **Native Linux Computer Use (`@deepseek-ai/dsh-cua-linux`):** X11 + AT-SPI2 desktop automation with persistent in-process MIT-SHM (`libXext`) capture + X11-safe speculative post-action capture, in-process XTest (`libXtst`) input dispatch (`xdotool`/`xclip` fallback), 42px vision-grid snap (`snapVisionGrid`), 64-bit dHash dedup (`dedupScreenshots`), and bounded AT-SPI2 AX-tree budgets (`maxAccessibilityBytes`).
- **1M-Context & 128-Agent Local Engine Support:** Zero-resend `/v1/files` SHA-256 image transport (`useFilesApi`), KV-safe `adaptiveThinking` (`toolStepBudget: 4096`, `softLanding: true`), focus-triggered `POST /v1/sessions/warm` L2 KV pre-warm (`warmOnFocus`), speculative mid-stream read-only tool pre-warm (`StreamReadPrewarmer`) + cross-agent `128 MiB` stat-validated read cache, and tuned SQLite WAL persistence (`mmap_size=256 MiB`, `cache_size=64 MiB`).
- **Memory & Long-Run Reliability:** `DISC #14401` archived-session PTC worker release + configurable `idleTtlMs` worker reaper, configurable English/locale session title locks (`language: en`), and `dsh-context` `v0.100.0+` compatibility.

---

## 3. Installation & Build

### Prerequisites
- Linux (`x86_64` or `aarch64`) with **Node.js `>= 24.22.3`** (or `>= 26.13.1`), **pnpm `11.x`**, **Python `>= 3.10`**, and **`gcc`/`clang`** (optional; enables the native C `dsh-subprocess-exec` launcher).
- X11 / XWayland desktop session (or headless `Xvfb`) + AT-SPI2 for Computer Use.

### Step 1: Install System Dependencies
Supports Debian/Ubuntu (`apt`), Fedora (`dnf`), and Arch Linux (`pacman`):
```bash
./scripts/linux/install-linux-deps.sh
```

Verify desktop & helper readiness:
```bash
python3 packages/computer-use/cua-linux/bin/dsh-cua-linux-helper --check
python3 packages/computer-use/cua-linux/bin/dsh-cua-linux-helper --self-test
```

### Step 2: Install, Build & Compile Native Launcher
```bash
pnpm install
pnpm run build
node packages/subprocess/subprocess-local/scripts/build-linux-exec.mjs
```

### Step 3: Launch
Standard web UI:
```bash
./scripts/linux/dsh-linux web
```

1M-Context / 128-Agent local OpenAI-compatible multimodal preset (e.g., Strata, vLLM, SGLang, llama.cpp on `http://127.0.0.1:8080/v1`):
```bash
export LOCAL_LLM_API_KEY="local-dev-key"
./scripts/linux/dsh-linux --profile web \
  --patch examples/linux/local-llm-1m-128agents.patch.yml \
  --host 127.0.0.1 --port 3080
```

---

## 4. Environment Variables Reference

| Variable | Default | Purpose |
|---|---|---|
| `DSH_SUBPROCESS_NATIVE_EXEC` | `1` (auto when compiled) | Set to `0` to force the Node.js `runner.js` bootstrap instead of `lib/dsh-subprocess-exec` |
| `DSH_HTTP_UNIX_SOCKET` | *(unset)* | Route loopback `http:` LLM requests (or `DSH_HTTP_UNIX_ORIGIN` allowlist) over a local Unix Domain Socket |
| `DSH_HTTP_UNIX_ORIGIN` | *(loopback `http:`)* | Comma-separated `http://` origins allowed to use `DSH_HTTP_UNIX_SOCKET` |
| `DSH_HTTP_UDS_CONTROL_CONNECTIONS` | `24` | Connection pool size for short UDS control RPCs (`/v1/sessions/warm`, `/v1/files`, `/health`, `/count_tokens`, `/v1/models`) |
| `DSH_CUA_IMAGE_FORMAT` | `auto` (`png`) | Capture format: `png0` (lossless zero-deflate), `jpeg` (fast lossy), `png` (`c1`), or `webp` (lossless compact) |
| `DSH_CUA_JPEG_QUALITY` | `85` | JPEG quality (`50`–`98`) when `DSH_CUA_IMAGE_FORMAT=jpeg` |
| `DSH_CUA_SPECULATIVE_CAPTURE` | `1` | X11-safe background post-action MIT-SHM screenshot pre-capture |
| `DSH_SQLITE_BUSY_TIMEOUT_MS` | `5000` | SQLite WAL `busy_timeout` for high-concurrency multi-agent sessions |

---

## 5. Systemd User Service & Headless Xvfb

A drop-in `systemd --user` template is provided at [examples/linux/dsh-web.service.example](examples/linux/dsh-web.service.example):

```bash
mkdir -p ~/.config/systemd/user
cp examples/linux/dsh-web.service.example ~/.config/systemd/user/dsh-web.service
# Edit ExecStart paths & LOCAL_LLM_API_KEY, then:
systemctl --user daemon-reload
systemctl --user enable --now dsh-web.service
```

For headless Linux servers without a physical display, run Computer Use inside `Xvfb`:
```bash
Xvfb :99 -screen 0 1920x1080x24 &
export DISPLAY=:99
```

---

## 6. Verification & Tests

```bash
# Linux CUA helper self-test
python3 packages/computer-use/cua-linux/bin/dsh-cua-linux-helper --self-test

# Linux Edition focused test suites
pnpm exec vitest run \
  packages/subprocess/subprocess-local/tests/linux-execve.spec.ts \
  packages/subprocess/subprocess-local/tests/native-linux-exec.spec.ts \
  packages/computer-use/cua-linux/tests/ \
  packages/util/http-proxy/tests/ \
  packages/compaction/compaction-tool-result-pruner/tests/ \
  packages/compaction/compaction-basic/tests/compaction-basic.spec.ts \
  packages/fs/tool-str-replace-editor/tests/ \
  packages/lsp/tool-lsp/tests/ \
  packages/llm/llm-pi-ai/tests/linux-edition.spec.ts

# Workspace typecheck & lint
pnpm run typecheck
pnpm run lint
```
