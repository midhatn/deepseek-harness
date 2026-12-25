/**
 * Cross-agent bounded stat-validated LRU text read cache.
 * Eliminates redundant disk reads across concurrent subagents inspecting shared source files,
 * while invalidating immediately on `write`, `edit`, `apply_patch`, or any stat version change.
 */
import type { FsInfo, FsTarget } from '@deepseek-ai/dsh-fs'

interface CacheEntry {
  readonly versionKey: string
  readonly content: string
  readonly byteLength: number
}

const MAX_CACHE_BYTES = 128 * 1024 * 1024
const MAX_SINGLE_FILE_BYTES = 4 * 1024 * 1024
const MAX_RECENT_FILES = 32

function versionSignature(info: FsInfo): string | undefined {
  if (info.size === undefined) return undefined
  return `${info.size}:${String(info.version)}`
}

/** Shared bounded LRU cache keyed by opaque FsTargetKey + FsInfo freshness version. */
export class SharedReadCache {
  private readonly entries = new Map<string, CacheEntry>()
  private totalBytes = 0
  private readonly recentFiles: string[] = []
  private lastWorkspace?: string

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

  invalidate(targetOrPath: FsTarget | string, workspace?: string): void {
    if (typeof targetOrPath === 'string') {
      this.deleteKey(targetOrPath)
      this.trackActive(targetOrPath, workspace)
      return
    }
    this.deleteKey(String(targetOrPath.targetKey))
    this.trackActive(targetOrPath.displayPath, workspace)
  }

  recordActive(filePath: string, workspace?: string): void {
    this.trackActive(filePath, workspace)
  }

  clear(workspace?: string): void {
    this.entries.clear()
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
