import { describe, expect, it } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import { extractReadPathsFromCode, sanitizePrewarmPath, StreamReadPrewarmer } from '../src/stream-prewarm.ts'

const CALL_ID = brandString<ToolCallId>('call-1')

describe('StreamReadPrewarmer', () => {
  it('emits native read/grep/glob paths mid-stream across chunked JSON deltas', () => {
    const emitted: string[][] = []
    const prewarmer = new StreamReadPrewarmer((paths) => { emitted.push([...paths]) })

    prewarmer.push({ type: 'tool-call-delta', index: 0, id: CALL_ID, name: 'read', argumentsDelta: '{"file_pa' })
    prewarmer.push({ type: 'tool-call-delta', index: 0, id: CALL_ID, argumentsDelta: 'th":"src/app.ts","limit":100}' })
    prewarmer.push({ type: 'tool-call-delta', index: 1, id: CALL_ID, name: 'grep', argumentsDelta: '{"path":"packages/core"}' })

    expect(emitted).toEqual([['src/app.ts'], ['packages/core']])
  })

  it('extracts JSON-escaped PTC run_code tools.read/grep/glob paths mid-stream with O(N) sliding scan', () => {
    const emitted: string[][] = []
    const prewarmer = new StreamReadPrewarmer((paths) => { emitted.push([...paths]) })

    prewarmer.push({
      type: 'tool-call-delta',
      index: 0,
      id: CALL_ID,
      name: 'run_code',
      argumentsDelta: '{"code":"const a = await tools.read({ file_path: \\"src/first',
    })
    expect(emitted).toEqual([])
    prewarmer.push({
      type: 'tool-call-delta',
      index: 0,
      id: CALL_ID,
      argumentsDelta: '.ts\\" }); const b = await tools.glob({ path: \'packages/fs\' });"}',
    })
    expect(emitted).toEqual([['src/first.ts', 'packages/fs']])

    // Duplicate on block-end is ignored.
    prewarmer.push({
      type: 'block-end',
      index: 0,
      block: {
        type: 'tool-call',
        id: CALL_ID,
        name: 'run_code',
        arguments: JSON.stringify({ code: 'await tools.read({ file_path: "src/first.ts" }); await tools.read({ file_path: "src/second.ts" });' }),
      },
    })
    expect(emitted).toEqual([['src/first.ts', 'packages/fs'], ['src/second.ts']])
  })

  it('ignores mutating/shell tools, rejects unsafe paths, deduplicates, and caps at 16 per step', () => {
    const emitted: string[] = []
    const prewarmer = new StreamReadPrewarmer((paths) => { emitted.push(...paths) })

    prewarmer.push({
      type: 'block-end',
      index: 0,
      block: { type: 'tool-call', id: CALL_ID, name: 'write', arguments: '{"file_path":"secret.txt"}' },
    })
    prewarmer.push({
      type: 'block-end',
      index: 1,
      block: { type: 'tool-call', id: CALL_ID, name: 'bash', arguments: '{"command":"cat foo.txt"}' },
    })
    expect(emitted).toEqual([])

    expect(sanitizePrewarmPath('https://example.com/a')).toBeUndefined()
    expect(sanitizePrewarmPath('bad\0path')).toBeUndefined()
    expect(sanitizePrewarmPath('${dynamic}')).toBeUndefined()
    expect(extractReadPathsFromCode('tools.read({ file_path: "a.ts" }); tools.grep({ path: "b.ts" })')).toEqual(['a.ts', 'b.ts'])

    const many = Array.from({ length: 24 }, (_, i) => `await tools.read({ file_path: "file_${i}.ts" });`).join('\n')
    prewarmer.push({
      type: 'block-end',
      index: 2,
      block: { type: 'tool-call', id: CALL_ID, name: 'run_code', arguments: JSON.stringify({ code: many }) },
    })
    expect(emitted).toHaveLength(16)
    expect(emitted[0]).toBe('file_0.ts')
    expect(emitted[15]).toBe('file_15.ts')
  })

  it('keeps child signal alive after normal finish and aborts only on stream failure or parent abort', () => {
    let seenSignal: AbortSignal | undefined
    const parent = new AbortController()
    const prewarmer = new StreamReadPrewarmer((_paths, sig) => { seenSignal = sig }, parent.signal)

    prewarmer.push({
      type: 'block-end',
      index: 0,
      block: { type: 'tool-call', id: CALL_ID, name: 'read', arguments: '{"file_path":"src/ok.ts"}' },
    })
    expect(seenSignal?.aborted).toBe(false)

    // Detaching releases the parent AbortSignal listener without cancelling in-flight reads.
    prewarmer.detach()
    parent.abort()
    expect(seenSignal?.aborted).toBe(false)

    prewarmer.abort()
    expect(seenSignal?.aborted).toBe(true)
  })
})
