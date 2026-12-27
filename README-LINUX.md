# DeepSeek Harness — Linux Edition Guide (`v0.4.0-rc.1-linux.1`)

Complete architecture, installation, performance tuning, and upgrade-migration guide for running **DeepSeek Harness** natively on Linux desktops, workstations, and headless servers.

> This fork tracks upstream [`deepseek-ai/deepseek-harness`](https://github.com/deepseek-ai/deepseek-harness) (`dsh-v0.4.0-rc.1`, commit `a27af8b272`) under the MIT License and adds native Linux Computer Use (`@deepseek-ai/dsh-cua-linux`), a 37× faster native C11 Linux subprocess launcher, KV-cache-safe 1M-context/128-agent orchestration, and Linux reliability fixes.

---

## 1. What's New in `v0.4.0-rc.1-linux.1`

### Upstream `dsh-v0.4.0-rc.1` Base Highlights (`53` New Commits Over `alpha.2` / `281` Over `alpha.1`)
- **Context Compaction Overhaul (`PR #10540` + `PR #10944`):** Pressure compaction no longer deducts `maxTokens` (`threshold = floor(min(0.9 × W, W − 32,768))` = **`943,718` tokens on 1M context**, `+216K` more warm KV tokens!) and **no longer runs retroactive tool-result pruning before summarizing** (natively preserving warm KV prefixes and unread tool results without custom flags).
- **On-Demand `computer-use` Runtime Skill (`PR #10293`):** Progressive disclosure (`progressiveDisclosure: true` default) loads the full CUA API catalog on demand via the `computer-use` skill; `cua-linux` aligns its `guidance.ts` to the API-first + `## Platform rules` layout.
- **Standardized PTC `scoped-repl` (`PR #10295`):** `@deepseek-ai/dsh-ptc-runtime-node` converges to strict persistent `scoped-repl` (former default keys accepted as no-ops; non-default `executionMode`/`scriptPersistence`/`replScoped` rejected).
- **Full-Text Session Search (`@deepseek-ai/dsh-session-search-sqlite`):** Built-in `node:sqlite` FTS5 trigram + CJK folded substring search with streamed `session/searchStream` — zero native npm addons, works out of the box on Linux `x86_64`/`aarch64` with Node `^24.22.3 || >=26.13.1`.
- **DeepSeek Low-Pixel-Budget Floor (`PR #11164`) & Logical Image Coordinates (`PR #10870`):** `MIN_IMAGE_PIXELS = 544 × 544` (`295,936` px) aligned in `dsh-cua-linux-helper`'s `solve_vision_grid()`.
- **Upstream Compaction `reasoningEffort` Fix (`PR #11223` / `alpha.3`):** Compaction summaries now natively inherit the active route's `reasoningEffort` (validated against model efforts), eliminating prompt-cache invalidation during compaction without custom patches.
- **Long-Conversation UI & Transcript Restyle Perf (`PR #11225`/`#11226`/`#11236`):** Eliminates transcript-wide CSS restyles during typing, composer resize, scrolling, sidebar transitions, and focus updates.
- **Cordis `4.2.2` Vendor Bump & Cross-Face Context Isolation (`PR #11229`/`#11230`/`#11237`):** Moves `MessageSourceMap` / LLM type map augmentations to `@deepseek-ai/dsh-llm/types` and enforces Client/Host Cordis Context isolation.
- **Unified `workspace/session-stop` Lifecycle (`PR #10140`), TypeScript 7.1 Default (`PR #11095`), & Chat `:has()` Stall Fix (`PR #11162`/`#11189`).**

### Linux Edition Improvements Carried & Upgraded on `rc.1`
| Category | Improvement | Impact |
|---|---|---|
| **Native Linux CUA (`@deepseek-ai/dsh-cua-linux`)** | First-class `platform: 'linux'` X11 + AT-SPI2 provider with persistent SysV MIT-SHM capture (`libXext`), X11-safe `SpeculativeCapturer`, XTest input (`libXtst`), `jpeg`/`png0`/`png`/`webp` encoding, `544×544`–`2048`-tok `42 px` vision snap, 64-bit dHash dedup, and AX-tree cap | Full Linux desktop Computer Use (upstream only ships macOS & Windows); `1920×1080` capture encodes in **`~9 ms` (`jpeg q=85`)** or **`~31 ms` (`png0` lossless)** |
| **Native C11 Linux Subprocess Launcher (`#15978`)** | Zero-dependency POSIX C11 `dsh-subprocess-exec.c` compiled automatically on Linux (`lib/dsh-subprocess-exec`, auto-fallback to `runner.js`; disable via `DSH_SUBPROCESS_NATIVE_EXEC=0`) | Eliminates per-spawn Node.js + `koffi` startup inside `systemd-run --user --scope` (**~30×–37× faster `bash`/`grep`/`glob` spawns**) |
| **Linux Signal Hygiene (`#16300`)** | Resets Node's inherited `SIGPIPE` & `SIGXFSZ` (`SIG_IGN`) back to `SIG_DFL` right before `execve` in both `dsh-subprocess-exec` and `linux-execve.ts` (restoring previous handlers on error) | Eliminates `Broken pipe` stderr noise and restores exact POSIX `PIPESTATUS=141` on piped commands (`cmd \| head`, `grep -q`) |
| **Parallel Read-Only Tools (`#10832`)** | Declares `isConcurrencySafe` on `str_replace_editor` (`command === 'view'`) and `lsp` (`goToDefinition`, `findReferences`, `goToImplementation`, `hover`) alongside `read`, `read_image`, `glob`, and `grep` | Concurrent execution for multi-file inspection and LSP navigation turns while keeping writes/edits strictly exclusive |
| **PTC Reset Dedup & `DISC #14401` / `session-stop` Lifecycle** | Prevents duplicate same-tool `ptc-mode` reset notices in one `agent/pre-step` (preserving `alpha.2`'s distinct per-tool `run_code` & `cua_run_code` reminders); releases retained PTC workers on BOTH `workspace/session-archived` AND `alpha.2`'s `workspace/session-stop` (`{ sessionIds }`), plus `idleTtlMs` reaping | Eliminates duplicate same-tool reminders & PTC Node worker leaks across session archive, permanent deletion, and idle timeouts |
| **KV-Cache & 1M/128-Agent Local Engine Tuning** | Native `rc.1` compaction `reasoningEffort` inheritance (`PR #11223`), `/v1/files` SHA-256 zero-resend image transport, `imageOffloadByteQuantum`, KV-safe `adaptiveThinking` (`toolStepBudget: 4096`, `softLanding: true`), focus-triggered `POST /v1/sessions/warm`, speculative mid-stream read-only pre-warm (`StreamReadPrewarmer`) + cross-agent `128 MiB` read cache, and KV-stable subagent/timeline ordering | Maximum prefix-cache hit rate and sub-second tool/focus latency on local 1M-context multimodal servers |
| **Split UDS Control-RPC Pool & SQLite WAL Tuning** | Lazily routes short UDS control RPCs (`/v1/sessions/warm`, `/v1/files`, `/health`, `/count_tokens`, `/v1/models`) to a compact `connections: 24` (`DSH_HTTP_UDS_CONTROL_CONNECTIONS`) UDS pool while keeping `256` for SSE streams; SQLite `WAL` + `synchronous=NORMAL` + `256 MiB` mmap + `64 MiB` cache + `DSH_SQLITE_BUSY_TIMEOUT_MS` | Eliminates 256-socket UDS open storms on control bursts and high-concurrency SQLite write contention |

---

## 2. Upgrading from `v0.4.0-alpha.1-linux.*` (Migration Checklist)

If you are upgrading an existing custom profile, plugin, or `cordis.patch.yml` from `alpha.1`:
1. **Remove obsolete `compaction-basic.pruneBeforeCompact`:** Upstream `alpha.2` (`PR #10944`) removed pressure-time tool pruning completely; use `thresholdRatio: 0.9` and `headroomTokens: 32768` (defaults).
2. **PTC `scoped-repl` convergence (`PR #10295`):** Remove any non-default `executionMode`, `scriptPersistence`, or `replScoped` keys from `ptc-runtime` (settings like `maxPendingCalls`, `maxOldGenerationSizeMb`, `maxOutputBytes`, `maxMessageBytes`, and `idleTtlMs` work unchanged).
3. **Custom plugins targeting `rc.1` (from `alpha.1`/`alpha.2`):**
   - Update `declare module '@deepseek-ai/dsh-llm'` augmentations (`MessageSourceMap`, `ContentBlockMap`, `FinishReasonMap`, `ModelModalityMap`) to `declare module '@deepseek-ai/dsh-llm/types'`.
   - Replace `ctx.agentLoop.create(...)` with `ctx.agents.create({ sessionId, agentOptions, meta })` (`inject: ['agents']`).
   - Replace `inject: ['timer']` / `ctx.timer` with `inject: ['std:timer']` / `ctx.std.timer`.
   - Update `workspace/session-stop` listeners from `({ sessionId })` to `({ sessionIds })`.
   - Update `session/search` RPC callers to streamed `session/searchStream` (search is now powered by `@deepseek-ai/dsh-session-search-sqlite`).
   - Custom Web compositions mounting `ui-commands` must mount `@deepseek-ai/dsh-client-commands` before `ui-commands`.

---

## 3. Installation & Build

### Prerequisites
- Linux (`x86_64` or `aarch64`) with **Node.js `^24.22.3` or `>= 26.13.1`**, **pnpm `11.28.5`**, **Python `>= 3.10`**, and **`gcc`/`clang`** (optional; enables the native C11 `dsh-subprocess-exec` launcher).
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
| `DSH_CUA_IMAGE_FORMAT` | `auto` (`png`) | Capture format: `jpeg` (fastest ~9 ms), `png0` (lossless zero-deflate), `png` (`c1`), or `webp` (lossless compact) |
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
  packages/bundle/web-app/tests/cua-platform.spec.ts \
  packages/util/http-proxy/tests/ \
  packages/compaction/compaction-basic/tests/compaction-basic.spec.ts \
  packages/fs/tool-str-replace-editor/tests/ \
  packages/lsp/tool-lsp/tests/ \
  packages/core/tool-registry-ptc/tests/ptc.spec.ts \
  packages/llm/llm-pi-ai/tests/linux-edition.spec.ts

# Workspace typecheck (TypeScript 7.1 default) & lint
pnpm run typecheck
pnpm run lint
```
