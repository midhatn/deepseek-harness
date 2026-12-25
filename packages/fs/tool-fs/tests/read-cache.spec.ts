import { describe, expect, it } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { FsInfo, FsTarget, FsTargetKey, FsVersion } from '@deepseek-ai/dsh-fs'
import { SharedReadCache } from '../src/read-cache.ts'

function makeTarget(key: string, displayPath: string): FsTarget {
  return { targetKey: brandString<FsTargetKey>(key), displayPath }
}

function makeInfo(version: string, size: number): FsInfo {
  return { version: brandString<FsVersion>(version), type: 'file', size }
}

describe('SharedReadCache', () => {
  it('returns cached text when stat version and size match, and invalidates on version change or write', () => {
    const cache = new SharedReadCache()
    const target = makeTarget('file:/repo/src/app.ts', 'src/app.ts')
    const v1 = makeInfo('v1', 12)
    const v2 = makeInfo('v2', 14)

    expect(cache.get(target, v1)).toBeUndefined()
    cache.set(target, v1, 'hello world!')
    expect(cache.size).toBe(1)
    expect(cache.bytes).toBe(12)
    expect(cache.get(target, v1)).toBe('hello world!')

    // Version bump automatically invalidates stale content.
    expect(cache.get(target, v2)).toBeUndefined()
    expect(cache.size).toBe(0)

    // Explicit invalidate drops entry immediately.
    cache.set(target, v2, 'hello updated!', '/workspace/demo')
    expect(cache.get(target, v2, '/workspace/demo')).toBe('hello updated!')
    expect((globalThis as { __dshRecentWorkspaceFiles?: { cwd?: string; files: readonly string[] } }).__dshRecentWorkspaceFiles)
      .toEqual({ cwd: '/workspace/demo', files: ['src/app.ts'] })

    cache.invalidate(target, '/workspace/demo')
    expect(cache.get(target, v2, '/workspace/demo')).toBeUndefined()

    cache.recordActive('src/extra.ts', '/workspace/next')
    expect((globalThis as { __dshRecentWorkspaceFiles?: { cwd?: string; files: readonly string[] } }).__dshRecentWorkspaceFiles)
      .toEqual({ cwd: '/workspace/next', files: ['src/extra.ts', 'src/app.ts'] })
  })
})
