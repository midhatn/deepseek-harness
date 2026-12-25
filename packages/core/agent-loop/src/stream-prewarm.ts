/**
 * Speculative mid-stream read-only file pre-warmer.
 *
 * Watches streaming `tool-call-delta` and `block-end` chunks for strictly read-only file paths
 * (`read`, `grep`, `glob`, and PTC `run_code`/`cua_run_code` `tools.read`/`grep`/`glob` calls)
 * and emits a decoupled fire-and-forget `tool-fs/prewarm` hint so `tool-fs` populates its
 * stat-validated LRU read cache while the LLM is still streaming trailing tokens.
 */
import type { StreamChunk } from '@deepseek-ai/dsh-llm'

/** Decoupled Cordis event payload for speculative read-only cache warming. */
export interface PrewarmHintPayload {
  readonly paths: readonly string[]
  readonly cwd?: string
  readonly signal: AbortSignal
}

declare module '@deepseek-ai/cordis' {
  interface Events {
    /** Fire-and-forget speculative read-only file cache pre-warm hint. */
    'tool-fs/prewarm'(payload: PrewarmHintPayload): void
  }
}

const MAX_PREWARM_PER_STEP = 16
const MAX_SCAN_BYTES = 256 * 1024
const MAX_PATH_LEN = 512
const SCAN_OVERLAP = 128

const NATIVE_READ_TOOLS = new Set(['read', 'grep', 'glob'])
const PTC_CODE_TOOLS = new Set(['run_code', 'cua_run_code'])

const NATIVE_PATH_RE = /"(?:file_path|path)"\s*:\s*"((?:\\.|[^"\\])*)"/gu
const PTC_ESCAPED_PATH_RE =
  /tools\.(?:read|grep|glob)\s*\(\s*\{[^}]{0,256}?(?:file_path|path)\s*:\s*(?:\\"|')([^"'\\\r\n]{1,512})(?:\\"|')/gu
const PTC_DECODED_PATH_RE =
  /tools\.(?:read|grep|glob)\s*\(\s*\{[^}]{0,256}?(?:file_path|path)\s*:\s*["']([^"'\r\n]{1,512})["']/gu

interface CallBuffer {
  name: string
  argBuf: string
  scanOffset: number
}

/** Validate and normalize a speculative file path candidate; returns undefined if unsafe or non-file. */
export function sanitizePrewarmPath(raw: string): string | undefined {
  const trimmed = raw.trim()
  if (trimmed.length === 0 || trimmed.length > MAX_PATH_LEN) return undefined
  if (trimmed.includes('\0') || trimmed.includes('\n') || trimmed.includes('\r')) return undefined
  if (trimmed.includes('://') || trimmed.includes('${')) return undefined
  return trimmed
}

/** Extract read-only file paths from decoded PTC JavaScript source. */
export function extractReadPathsFromCode(code: string): string[] {
  const out: string[] = []
  PTC_DECODED_PATH_RE.lastIndex = 0
  let match = PTC_DECODED_PATH_RE.exec(code)
  while (match !== null) {
    const raw = match[1]
    if (raw !== undefined) {
      const clean = sanitizePrewarmPath(raw)
      if (clean !== undefined) out.push(clean)
    }
    match = PTC_DECODED_PATH_RE.exec(code)
  }
  return out
}

/** Per-step streaming scanner emitting bounded, deduplicated read-only pre-warm hints. */
export class StreamReadPrewarmer {
  private readonly calls = new Map<number, CallBuffer>()
  private readonly seen = new Set<string>()
  private readonly controller = new AbortController()
  private readonly parentSignal?: AbortSignal
  private readonly onParentAbort = (): void => { this.controller.abort() }

  constructor(
    private readonly emitHint: (paths: readonly string[], signal: AbortSignal) => void,
    parentSignal?: AbortSignal,
  ) {
    if (parentSignal !== undefined) {
      this.parentSignal = parentSignal
      if (parentSignal.aborted) {
        this.controller.abort()
      } else {
        parentSignal.addEventListener('abort', this.onParentAbort, { once: true })
      }
    }
  }

  /**
   * Detach the parent AbortSignal listener and release buffered argument strings without aborting
   * already-launched speculative reads so they finish landing in `SharedReadCache`.
   */
  detach(): void {
    this.parentSignal?.removeEventListener('abort', this.onParentAbort)
    this.calls.clear()
  }

  /** Abort in-flight speculative reads (called on stream failure or cancellation only). */
  abort(): void {
    this.controller.abort()
    this.detach()
  }

  /** Inspect one streaming chunk and emit any newly discovered read-only paths. */
  push(chunk: StreamChunk): void {
    if (this.controller.signal.aborted || this.seen.size >= MAX_PREWARM_PER_STEP) return
    if (chunk.type === 'tool-call-delta') {
      this.onDelta(chunk.index, chunk.name, chunk.argumentsDelta)
      return
    }
    if (chunk.type === 'block-end' && chunk.block.type === 'tool-call') {
      this.onBlockEnd(chunk.block.name, chunk.block.arguments)
    }
  }

  private onDelta(index: number, name: string | undefined, delta: string): void {
    let state = this.calls.get(index)
    if (state === undefined) {
      state = { name: name ?? '', argBuf: '', scanOffset: 0 }
      this.calls.set(index, state)
    } else if (name !== undefined && name.length > 0 && state.name.length === 0) {
      state.name = name
    }
    if (state.argBuf.length >= MAX_SCAN_BYTES) return
    if (delta.length > 0) {
      const remaining = MAX_SCAN_BYTES - state.argBuf.length
      state.argBuf += delta.length <= remaining ? delta : delta.slice(0, remaining)
    }
    if (NATIVE_READ_TOOLS.has(state.name)) {
      this.scanRegex(state, NATIVE_PATH_RE, true)
    } else if (PTC_CODE_TOOLS.has(state.name)) {
      this.scanRegex(state, PTC_ESCAPED_PATH_RE, false)
    }
  }

  private scanRegex(state: CallBuffer, pattern: RegExp, jsonUnescape: boolean): void {
    const start = Math.max(0, state.scanOffset - SCAN_OVERLAP)
    const slice = state.argBuf.slice(start)
    pattern.lastIndex = 0
    const discovered: string[] = []
    let lastEnd = 0
    let match = pattern.exec(slice)
    while (match !== null) {
      lastEnd = match.index + match[0].length
      const raw = match[1]
      if (raw !== undefined) {
        let decoded = raw
        if (jsonUnescape) {
          try {
            decoded = JSON.parse(`"${raw}"`) as string
          } catch {
            decoded = ''
          }
        }
        const clean = sanitizePrewarmPath(decoded)
        if (clean !== undefined) discovered.push(clean)
      }
      match = pattern.exec(slice)
    }
    state.scanOffset = lastEnd > 0
      ? Math.max(state.scanOffset, start + lastEnd)
      : Math.max(state.scanOffset, state.argBuf.length)
    this.emitNew(discovered)
  }

  private onBlockEnd(name: string, rawArgs: string): void {
    if (!NATIVE_READ_TOOLS.has(name) && !PTC_CODE_TOOLS.has(name)) return
    let parsed: unknown
    try {
      parsed = JSON.parse(rawArgs)
    } catch {
      return
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return
    const record = parsed as Record<string, unknown>
    const discovered: string[] = []
    if (NATIVE_READ_TOOLS.has(name)) {
      const candidate = typeof record['file_path'] === 'string'
        ? record['file_path']
        : typeof record['path'] === 'string'
          ? record['path']
          : undefined
      if (candidate !== undefined) {
        const clean = sanitizePrewarmPath(candidate)
        if (clean !== undefined) discovered.push(clean)
      }
    } else if (PTC_CODE_TOOLS.has(name) && typeof record['code'] === 'string') {
      discovered.push(...extractReadPathsFromCode(record['code']))
    }
    this.emitNew(discovered)
  }

  private emitNew(candidates: readonly string[]): void {
    if (candidates.length === 0 || this.seen.size >= MAX_PREWARM_PER_STEP) return
    const fresh: string[] = []
    for (const candidate of candidates) {
      if (this.seen.size >= MAX_PREWARM_PER_STEP) break
      if (this.seen.has(candidate)) continue
      this.seen.add(candidate)
      fresh.push(candidate)
    }
    if (fresh.length > 0) this.emitHint(fresh, this.controller.signal)
  }
}
