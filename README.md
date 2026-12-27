# DeepSeek Harness — Linux Edition

English | [中文 (Upstream)](README.zh.md)

**A supercharged, production-hardened Linux fork of [DeepSeek Harness (`deepseek-ai/deepseek-harness`)](https://github.com/deepseek-ai/deepseek-harness)** (`dsh v0.4.0-rc.1+`).

Upstream DeepSeek Harness ships native Computer Use only for macOS and Windows (`@deepseek-ai/dsh-cua-macos` and `@deepseek-ai/dsh-cua-windows`) and disables `ui-cua` on Linux. **DeepSeek Harness — Linux Edition** brings **first-class native Linux desktop automation** together with **20+ battle-tested KV-cache, multi-agent concurrency, memory-leak, SQLite, networking, and local-inference performance upgrades** engineered directly into the TypeScript monorepo.

---

## What's New Over Upstream `deepseek-ai/deepseek-harness`

| Area | Upstream `deepseek-harness` | DeepSeek Harness — Linux Edition |
|---|---|---|
| **Linux Computer Use (CUA)** | Disabled on Linux (`darwin`/`win32` only) | First-class **`@deepseek-ai/dsh-cua-linux`** wired into `dsh-cua` UI, `web-app` bundle, permissions panel, and Linux key notation (`Ctrl` / `Alt` / `Super`) |
| **Linux Capture & Input Speed** | N/A | Persistent-buffer **`libXext` MIT-SHM (`XShmGetImage`)** w/ X11 error guard + **X11-safe speculative post-action pre-capture** + in-process **`libXtst` (`XTest`)** input dispatch (eliminating 2–18 `xdotool` forks per click/drag), with automatic GDK / `xdotool` fallbacks |
| **CUA Vision & Context Efficiency** | Full-res PNG, unbounded AX trees | Optional **42 px vision-grid pre-snap**, **lossless WebP**, **ROI zoom-crop**, **64-bit perceptual dHash dedup** (taskbar clock masked), **KV-safe AX-tree byte cap** (`DISC #16041`), and **multi-action PTC batching guidance** |
| **Cross-Agent KV Prefix Sharing** | Turn-1 context order varies; `subagent:identity` & `persona` break leading prefix; unsorted JSON tool schemas | Deterministic **Turn-1 Step-1 context ordering**, late-ordered **`subagent:identity` (`999999`)**, **`subagent:persona` (`999998`)**, **`timeline:state/maintenance` (`999990/999991`)**, and **canonical sorted-key JSON tool schemas** |
| **Compaction & Reasoning Stability** | `alpha.2` compaction overhaul (`PR #10540` / `#10944`) + `rc.1` `reasoningEffort` preservation (`PR #11223`) | Built cleanly on `v0.4.0-rc.1`'s native pressure-free compaction & `reasoningEffort` inheritance (preserving token-0 KV prefix across summaries) |
| **Adaptive Thinking Budget** | Unbounded thinking on mechanical tool-only turns | Opt-in **KV-cache-safe `adaptiveThinking`**: never mutates token-0 `reasoning_effort`, instead passes `reasoning_soft_landing: true` + `thinking_budget` on clean mechanical tool continuations while keeping Turn 1 & error turns unbounded |
| **Local `/v1/files` & Image Budgets** | Re-encodes & re-uploads multi-MB base64 blobs every turn; no byte-offload quantum | Opt-in **`useFilesApi: true`** (`strata-file://` / `file://` passthrough + 2048-entry LRU + auto-eviction), **512-entry base64 LRU**, and **`imageOffloadByteQuantum`** |
| **PTC Worker Leak Fix (`DISC #14401`)** | Archived, stopped & idle sessions retain persistent Node PTC workers indefinitely | Automatic **`runtime.release(agent)` on `workspace/session-archived` & `workspace/session-stop`** + configurable **idle TTL reaper (`idleTtlMs`)** |
| **High-Concurrency Networking** | Default `undici` timeouts abort 500K–1M cold prefills; no `TCP_NODELAY`; no UDS | Global `undici` dispatcher (`headersTimeout: 0`, `bodyTimeout: 0`, `connections: 256`, `keepAliveTimeout: 60s`, **`connect.noDelay: true`**, loopback-`http:`-scoped **`DSH_HTTP_UNIX_SOCKET`** / `DSH_HTTP_UNIX_ORIGIN`) |
| **SQLite Persistence Throughput** | `PRAGMA synchronous = FULL`, fixed `5 s` busy timeout | WAL + **`PRAGMA synchronous = NORMAL`**, **`mmap_size = 256 MiB`**, **`cache_size = 64 MiB`**, **`temp_store = MEMORY`**, configurable **`DSH_SQLITE_BUSY_TIMEOUT_MS`** (default `5000`) |
| **Speculative Pre-Warm & Read Cache** | Parallel subagents re-read files from disk after `finish_reason=stop` | **Speculative mid-stream read-only pre-warm** (`dsh-agent-loop` `StreamReadPrewarmer` -> `dsh-tool-fs` sandboxed `128 MiB` stat-validated LRU + in-flight coalescing) + optional `X-Strata-Workspace` / `X-Strata-Active-Files` headers |
| **Session Focus KV Pre-Warm** | Switching tabs waits until prompt submit to restore server L2 KV slots | Opt-in **`warmOnFocus: true`** (`session-controller` `session/focused` -> fire-and-forget `POST /v1/sessions/warm`, zero image I/O, debounce + `404`/`405` negative cache) |
| **Locale-Respecting Session Titles** | Hardcoded multi-language prompt can drift to CJK on mixed code prompts | Configurable **`language`** option (`'auto'` default, `'en'` for strict English titles, or any locale) on both `session-title-first-prompt-llm` and `session-title-all-prompts-llm` |
| **Native C Subprocess Launcher & Signal Fix** | Node.js + `koffi` booted per spawn (~50–110 ms/call); `SIGPIPE`/`SIGXFSZ` leaked as `SIG_IGN` (`#15978`, `#16300`) | Zero-dep C11 **`dsh-subprocess-exec`** launcher (auto-fallback to `runner.js`) + `SIG_DFL` reset on `SIGPIPE`/`SIGXFSZ` |
| **Parallel Read Tools & PTC/Compaction Fixes** | `str_replace_editor(view)` & `lsp` serialized (`#10832`); duplicate same-tool PTC reset reminders; missing `workspace/session-stop` / `workspace/session-archived` PTC cleanup | `isConcurrencySafe` on `view` & `lsp`, same-tool PTC reset dedup (preserving `alpha.2` per-tool `run_code`/`cua_run_code` reminders), and `workspace/session-stop` + `workspace/session-archived` worker release (upstream `alpha.2` `PR #10944` natively removed pressure pruning!) |
| **Split UDS Control Pool & Fast CUA Formats** | Single 256-conn pool for all UDS calls; PNG c1 / lossless WebP only | Lazy **`connections: 24` UDS control-RPC pool** (`/v1/sessions/warm`, `/v1/files`, `/health`, `/count_tokens`) + **`png0`** (zero-deflate lossless) & **`jpeg`** fast CUA capture |
| **Linux Deployment Kit** | None | Distro-aware **`scripts/linux/install-linux-deps.sh`**, tuned **`scripts/linux/dsh-linux`** (`UV_THREADPOOL_SIZE=32`, V8 16 GiB heap), **1M-context / 128-agent preset**, and **systemd user unit template** |

---

## Quick Start on Linux

### 1. Prerequisites

- **Node.js** `>= 24.22.3` (or `>= 26.13.1`) and **pnpm** `11.x`
- **Linux X11 desktop** (XFCE, MATE, Cinnamon, KDE/GNOME on Xorg, i3, Openbox, or headless `Xvfb`) with AT-SPI2 for native Computer Use

Install Linux Computer Use system dependencies (Ubuntu/Debian, Fedora, or Arch):

```bash
./scripts/linux/install-linux-deps.sh
```

Verify your desktop environment (X11/Wayland detection, MIT-SHM, XTest, Pillow, PyGObject typelibs):

```bash
python3 packages/computer-use/cua-linux/bin/dsh-cua-linux-helper --check
```

### 2. Clone, Build & Launch

```bash
git clone https://github.com/midhatn/deepseek-harness.git
cd deepseek-harness
pnpm install
pnpm run build
./scripts/linux/dsh-linux web
```

### 3. Launch with the 1M-Context / 128-Agent Local Engine Preset

Ready for any local OpenAI-compatible multimodal server (such as Strata, vLLM, SGLang, or llama.cpp running on `http://127.0.0.1:8080/v1`):

```bash
export LOCAL_LLM_API_KEY="local-dev-key"
./scripts/linux/dsh-linux --profile web \
  --patch examples/linux/local-llm-1m-128agents.patch.yml \
  --host 127.0.0.1 --port 3080
```

See [examples/linux/dsh-web.service.example](examples/linux/dsh-web.service.example) for a drop-in `systemd --user` service unit.

### 4. Compatible Ecosystem Plugins (`dsh-context`)

Fully compatible with [`dsh-context` `v0.100.0+`](https://github.com/bowenliang123/dsh-context) (commit `b709ff98c` and newer, supporting the `0.4.0-alpha.2+` `session.events` and `remote:session`/`remote:desktopFiles` client seams out of the box).

---

## Architecture & Package Map

- [`packages/computer-use/cua-linux`](packages/computer-use/cua-linux/README.md) — Native Linux X11 + AT-SPI2 Computer Use provider (`@deepseek-ai/dsh-cua-linux`) with MIT-SHM capture, XTest input, V4.1 vision-grid snap, WebP encoding, dHash dedup, and AX-tree cap
- `packages/computer-use/cua` — First-class `platform: 'linux'` permissions, UI panel, and keyboard notation (`Ctrl`/`Alt`/`Super`)
- `packages/core/agent-loop`, `packages/subagent/tool-subagent-control`, `packages/subagent/subagent`, `packages/experimental/timeline` — KV-cache-optimal prompt & context ordering across 128-agent runs
- `packages/llm/llm-pi-ai`, `packages/api/session-controller` & `patches/@earendil-works__pi-ai@1.11.0.patch` — `/v1/files` SHA-256 zero-resend image transport, `imageOffloadByteQuantum`, 512-entry base64 LRU, canonical tool JSON sorting, KV-safe `adaptiveThinking`, opt-in `warmOnFocus` (`POST /v1/sessions/warm`), and `REST` workspace headers
- `packages/core/tool-registry-ptc` & `packages/ptc-runtime/ptc-runtime-node` — `DISC #14401` archived-session PTC release + idle TTL worker reaper
- `packages/util/http-proxy` — High-concurrency zero-timeout keep-alive `undici` dispatcher with `TCP_NODELAY` & optional `DSH_HTTP_UNIX_SOCKET`
- `packages/session/session-persistence-sqlite` — Tuned WAL + `synchronous=NORMAL` + `256 MiB` mmap + `64 MiB` cache + configurable `DSH_SQLITE_BUSY_TIMEOUT_MS`
- `packages/fs/tool-fs` & `packages/core/agent-loop` — Speculative mid-stream read-only pre-warm (`StreamReadPrewarmer`) + cross-agent stat-validated `128 MiB` LRU read cache with in-flight coalescing & instant mutation invalidation
- `packages/compaction/compaction-basic` — Uses upstream `v0.4.0-rc.1` native compaction (`PR #10540` + `#10944` 90% / no-prune + `PR #11223` `reasoningEffort` inheritance)
- `packages/session/session-title-first-prompt-llm` & `packages/experimental/session-title-all-prompts-llm` — Configurable `language` lock

---

## Development & Testing

```bash
# Run Linux CUA self-test & unit suite
python3 packages/computer-use/cua-linux/bin/dsh-cua-linux-helper --self-test
pnpm exec vitest run packages/computer-use/cua-linux/tests/

# Typecheck & lint
pnpm run typecheck
pnpm run lint
```

Review the [safety notice](SAFETY.md) before enabling Computer Use or autonomous execution.

---

## Attribution & License

This repository is a fork of **[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)** by **DeepSeek AI**, built on [Cordis](https://github.com/cordiverse/cordis) ([arXiv:2608.25512](https://arxiv.org/abs/2608.25512)).

```bibtex
@misc{deepseek-harness2026,
  title={DeepSeek Harness: Everything is a Plugin},
  author={DeepSeek-AI},
  year={2026},
  publisher={GitHub},
  howpublished={\url{https://github.com/deepseek-ai/deepseek-harness}},
}
```

Licensed under the **[MIT License](LICENSE)**. Third-party dependencies and notices are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
