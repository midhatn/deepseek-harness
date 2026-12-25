import { describe, expect, it } from 'vitest'
import { resolveProfiles } from '../src/config.ts'
import { canonicalJson, evictFilesApiCache, filesApiEndpoint, toPiContext } from '../src/context.ts'

describe('llm-pi-ai Linux Edition upgrades', () => {
  it('canonicalizes nested tool parameter keys and sorts tools deterministically for KV prefix caching', () => {
    expect(JSON.stringify(canonicalJson({ z: 1, a: { c: 3, b: 2 }, arr: [{ y: 1, x: 2 }] })))
      .toBe('{"a":{"b":2,"c":3},"arr":[{"x":2,"y":1}],"z":1}')

    const ctx = toPiContext({
      provider: 'local',
      model: 'test',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      tools: [
        { name: 'zeta', description: 'z', parameters: { type: 'object', properties: { b: { type: 'string' }, a: { type: 'number' } } } },
        { name: 'alpha', description: 'a', parameters: { type: 'object', properties: { d: { type: 'boolean' }, c: { type: 'string' } } } },
      ],
    })
    expect(ctx.tools?.map(tool => tool.name)).toEqual(['alpha', 'zeta'])
    expect(Object.keys((ctx.tools?.[0]?.parameters as { properties: Record<string, unknown> }).properties)).toEqual(['c', 'd'])
    expect(Object.keys((ctx.tools?.[1]?.parameters as { properties: Record<string, unknown> }).properties)).toEqual(['a', 'b'])
  })

  it('resolves files API endpoints cleanly and evicts cached entries without throwing', () => {
    expect(filesApiEndpoint('http://127.0.0.1:8080/v1')).toBe('http://127.0.0.1:8080/v1/files')
    expect(filesApiEndpoint('http://127.0.0.1:8080/v1/')).toBe('http://127.0.0.1:8080/v1/files')
    expect(filesApiEndpoint('http://127.0.0.1:8080')).toBe('http://127.0.0.1:8080/v1/files')
    expect(() => { evictFilesApiCache('http://127.0.0.1:8080/v1') }).not.toThrow()
  })

  it('validates imageOffloadByteQuantum, useFilesApi, adaptiveThinking, and sendWorkspaceHeaders', () => {
    const resolved = resolveProfiles({
      local: {
        api: 'openai-completions',
        baseURL: 'http://127.0.0.1:8080/v1',
        maxRequestImageBytes: 536_870_912,
        imageOffloadByteQuantum: 67_108_864,
        useFilesApi: true,
        adaptiveThinking: { enabled: true, toolStepBudget: 4096, softLanding: true },
        sendWorkspaceHeaders: true,
        models: [{ id: 'test-model' }],
      },
    })
    const profile = resolved.get('local')
    expect(profile?.imageOffloadByteQuantum).toBe(67_108_864)
    expect(profile?.useFilesApi).toBe(true)
    expect(profile?.adaptiveThinking).toEqual({ enabled: true, toolStepBudget: 4096, softLanding: true })
    expect(profile?.sendWorkspaceHeaders).toBe(true)

    expect(() => resolveProfiles({
      bad: {
        api: 'openai-completions',
        baseURL: 'http://127.0.0.1:8080/v1',
        maxRequestImageBytes: 1024,
        imageOffloadByteQuantum: 2048,
        models: [{ id: 'test-model' }],
      },
    })).toThrow(/imageOffloadByteQuantum/u)
  })
})
