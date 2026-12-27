/**
 * Cross-agent bounded stat-validated LRU text read cache with in-flight speculative pre-warm
 * coalescing. Eliminates redundant disk reads across concurrent subagents inspecting shared
 * source files, while invalidating immediately on `write`, `edit`, `apply_patch`, or stat change.
 */
import type { FsInfo, FsTarget } from '@deepseek-ai/dsh-fs'
import type { FileOperations } from './exec-host.ts'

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

interface CacheEntry {
  readonly versionKey: string
  readonly content: string
  readonly byteLength: number
}

interface InflightEntry {
  readonly token: symbol
  readonly versionKey: string
  readonly promise: Promise<string | undefined>
}

const MAX_CACHE_BYTES = 128 * 1024 * 1024
const MAX_SINGLE_FILE_BYTES = 4 * 1024 * 1024
const MAX_RECENT_FILES = 32
const MAX_PREWARM_CONCURRENCY = 4

function versionSignature(info: FsInfo): string | undefined {
  if (info.size === undefined) return undefined
  return `${info.size}:${String(info.version)}`
}

/** Shared bounded LRU cache keyed by opaque FsTargetKey + FsInfo freshness version. */
export class SharedReadCache {
  private readonly entries = new Map<string, CacheEntry>()
  private readonly inflight = new Map<string, InflightEntry>()
  private totalBytes = 0
  private readonly recentFiles: string[] = []
  private lastWorkspace?: string

  hasFresh(target: FsTarget, info: FsInfo): boolean {
    const sig = versionSignature(info)
    if (sig === undefined) return false
    const hit = this.entries.get(String(target.targetKey))
    return hit !== undefined && hit.versionKey === sig
  }

  get(target: FsTarget, info: FsInfo, workspace?: string): string | undefined {
    const sig = versionSignature(info)
    if (sig === undefined) return undefined
    const key = String(target.targetKey)
    const hit = this.entries.get(key)
    if (hit === undefined || hit.versionKey !== sig) {
      if (hit !== undefined) this.deleteKey(key)
      return undefined
    }
    // Promote to MRU.
    this.entries.delete(key)
    this.entries.set(key, hit)
    this.trackActive(target.displayPath, workspace)
    return hit.content
  }

  /** Await an in-flight speculative pre-warm for the exact same stat version if one is running. */
  async awaitInflight(target: FsTarget, info: FsInfo, workspace?: string): Promise<string | undefined> {
    const sig = versionSignature(info)
    if (sig === undefined) return undefined
    const key = String(target.targetKey)
    const pending = this.inflight.get(key)
    if (pending === undefined || pending.versionKey !== sig) return undefined
    const content = await pending.promise
    if (content !== undefined) this.trackActive(target.displayPath, workspace)
    return content
  }

  set(target: FsTarget, info: FsInfo, content: string, workspace?: string): void {
    const sig = versionSignature(info)
    if (sig === undefined) return
    const byteLength = Buffer.byteLength(content, 'utf8')
    if (byteLength > MAX_SINGLE_FILE_BYTES) return
    const key = String(target.targetKey)
    if (this.entries.has(key)) this.deleteKey(key)
    while (this.totalBytes + byteLength > MAX_CACHE_BYTES && this.entries.size > 0) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.deleteKey(oldest)
    }
    this.entries.set(key, { versionKey: sig, content, byteLength })
    this.totalBytes += byteLength
    this.trackActive(target.displayPath, workspace)
  }

  /**
   * Speculatively pre-warm read-only regular files through the sandboxed `FileOperations`
   * service (`resolve` -> `stat` -> `readText`). Never emits `fs/observed` and never throws.
   */
  async prewarm(
    fs: Pick<FileOperations, 'resolve' | 'stat' | 'readText'>,
    paths: readonly string[],
    cwd?: string,
    signal?: AbortSignal,
  ): Promise<void> {
    if (paths.length === 0 || signal?.aborted) return
    let cursor = 0
    const workerCount = Math.min(MAX_PREWARM_CONCURRENCY, paths.length)
    const worker = async (): Promise<void> => {
      while (cursor < paths.length) {
        if (signal?.aborted) return
        const filePath = paths[cursor++]
        if (filePath === undefined) return
        await this.prewarmOne(fs, filePath, cwd, signal)
      }
    }
    await Promise.all(Array.from({ length: workerCount }, () => worker()))
  }

  private async prewarmOne(
    fs: Pick<FileOperations, 'resolve' | 'stat' | 'readText'>,
    filePath: string,
    cwd?: string,
    signal?: AbortSignal,
  ): Promise<void> {
    try {
      if (signal?.aborted) return
      const target = await fs.resolve(filePath, {
        ...cwd === undefined ? {} : { cwd },
        ...signal === undefined ? {} : { signal },
      })
      if (signal?.aborted) return
      const info = await fs.stat(target, signal)
      if (info?.type !== 'file' || info.size === undefined || info.size > MAX_SINGLE_FILE_BYTES) return
      const sig = versionSignature(info)
      if (sig === undefined) return
      const key = String(target.targetKey)
      if (this.hasFresh(target, info) || this.inflight.has(key)) return

      const token = Symbol('inflight')
      const promise = (async (): Promise<string | undefined> => {
        try {
          if (signal?.aborted) return undefined
          const content = await fs.readText(target, signal)
          if (signal?.aborted) return undefined
          // Only commit if not invalidated while the read was in flight.
          if (this.inflight.get(key)?.token === token) {
            this.set(target, info, content, cwd)
            return content
          }
          return undefined
        } catch {
          return undefined
        } finally {
          if (this.inflight.get(key)?.token === token) this.inflight.delete(key)
        }
      })()
      this.inflight.set(key, { token, versionKey: sig, promise })
      await promise
    } catch {
      // Speculative pre-warm is strictly best-effort and must never surface errors.
    }
  }

  invalidate(targetOrPath: FsTarget | string, workspace?: string): void {
    if (typeof targetOrPath === 'string') {
      this.deleteKey(targetOrPath)
      this.inflight.delete(targetOrPath)
      this.trackActive(targetOrPath, workspace)
      return
    }
    const key = String(targetOrPath.targetKey)
    this.deleteKey(key)
    this.inflight.delete(key)
    this.trackActive(targetOrPath.displayPath, workspace)
  }

  recordActive(filePath: string, workspace?: string): void {
    this.trackActive(filePath, workspace)
  }

  clear(workspace?: string): void {
    this.entries.clear()
    this.inflight.clear()
    this.totalBytes = 0
    if (workspace) {
      this.lastWorkspace = workspace
      ;(globalThis as { __dshRecentWorkspaceFiles?: { cwd?: string; files: readonly string[] } })
        .__dshRecentWorkspaceFiles = {
          cwd: this.lastWorkspace,
          files: [...this.recentFiles],
        }
    }
  }

  get size(): number {
    return this.entries.size
  }

  get bytes(): number {
    return this.totalBytes
  }

  get inflightCount(): number {
    return this.inflight.size
  }

  private deleteKey(key: string): void {
    const existing = this.entries.get(key)
    if (existing === undefined) return
    this.entries.delete(key)
    this.totalBytes -= existing.byteLength
  }

  private trackActive(filePath: string, workspace?: string): void {
    if (workspace) this.lastWorkspace = workspace
    const idx = this.recentFiles.indexOf(filePath)
    if (idx !== -1) this.recentFiles.splice(idx, 1)
    this.recentFiles.unshift(filePath)
    if (this.recentFiles.length > MAX_RECENT_FILES) this.recentFiles.length = MAX_RECENT_FILES
    ;(globalThis as { __dshRecentWorkspaceFiles?: { cwd?: string; files: readonly string[] } })
      .__dshRecentWorkspaceFiles = {
        ...this.lastWorkspace === undefined ? {} : { cwd: this.lastWorkspace },
        files: [...this.recentFiles],
      }
  }
}

/** Process-wide shared read cache reused safely across parallel subagents. */
export const sharedReadCache = new SharedReadCache()
