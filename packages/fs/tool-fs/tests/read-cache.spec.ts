import { describe, expect, it } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { FsInfo, FsTarget, FsTargetKey, FsVersion } from '@deepseek-ai/dsh-fs'
import { SharedReadCache } from '../src/read-cache.ts'

function makeTarget(key: string, displayPath: string): FsTarget {
  return { targetKey: brandString<FsTargetKey>(key), displayPath }
}

function makeInfo(version: string, size: number, type: FsInfo['type'] = 'file'): FsInfo {
  return { version: brandString<FsVersion>(version), type, size }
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

    // Explicit invalidate drops entry immediately and tracks workspace cwd.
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

  it('coalesces in-flight speculative pre-warm reads, respects concurrency/size caps, and drops invalidated in-flight reads', async () => {
    const cache = new SharedReadCache()
    let readCalls = 0
    let activeReads = 0
    let maxActiveReads = 0
    const gates = new Map<string, PromiseWithResolvers<string>>()

    const mockFs = {
      resolve(filePath: string) {
        return Promise.resolve(makeTarget(`file:/repo/${filePath}`, filePath))
      },
      stat(target: FsTarget) {
        if (target.displayPath === 'huge.bin') return Promise.resolve(makeInfo('v1', 5 * 1024 * 1024))
        if (target.displayPath === 'dir') return Promise.resolve(makeInfo('v1', 0, 'directory'))
        return Promise.resolve(makeInfo('v1', 10))
      },
      async readText(target: FsTarget) {
        readCalls += 1
        activeReads += 1
        maxActiveReads = Math.max(maxActiveReads, activeReads)
        try {
          const gate = gates.get(target.displayPath)
          if (gate !== undefined) return await gate.promise
          return `body:${target.displayPath}`
        } finally {
          activeReads -= 1
        }
      },
    }

    // 1. In-flight coalescing avoids duplicate disk read when read tool arrives mid-prewarm.
    const gateA = Promise.withResolvers<string>()
    gates.set('a.ts', gateA)
    const warmPromise = cache.prewarm(mockFs, ['a.ts', 'huge.bin', 'dir'], '/workspace/demo')
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(cache.inflightCount).toBe(1)

    const coalesced = cache.awaitInflight(makeTarget('file:/repo/a.ts', 'a.ts'), makeInfo('v1', 10), '/workspace/demo')
    gateA.resolve('fresh-a')
    expect(await coalesced).toBe('fresh-a')
    await warmPromise
    expect(readCalls).toBe(1)
    expect(cache.get(makeTarget('file:/repo/a.ts', 'a.ts'), makeInfo('v1', 10))).toBe('fresh-a')

    // 2. Concurrent invalidate during in-flight prewarm prevents stale write-back.
    const gateB = Promise.withResolvers<string>()
    gates.set('b.ts', gateB)
    const warmB = cache.prewarm(mockFs, ['b.ts'], '/workspace/demo')
    await new Promise(resolve => setTimeout(resolve, 10))
    const targetB = makeTarget('file:/repo/b.ts', 'b.ts')
    cache.invalidate(targetB, '/workspace/demo')
    gateB.resolve('stale-b')
    await warmB
    expect(cache.get(targetB, makeInfo('v1', 10))).toBeUndefined()

    // 3. Concurrency cap <= 4 across 8 files.
    gates.clear()
    await cache.prewarm(mockFs, ['f1', 'f2', 'f3', 'f4', 'f5', 'f6', 'f7', 'f8'], '/workspace/demo')
    expect(maxActiveReads).toBeLessThanOrEqual(4)
    expect(cache.get(makeTarget('file:/repo/f8', 'f8'), makeInfo('v1', 10))).toBe('body:f8')
  })
})
