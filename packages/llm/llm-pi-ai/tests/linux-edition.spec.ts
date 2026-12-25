import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  AttachmentStore,
  type AttachmentId,
  type ImageAttachmentLimits,
  type ImageAttachmentRef,
  type ImageVariantId,
  type RequestImageAttachment,
  type SaveImageAttachment,
  type StoredImageAttachment,
} from '@deepseek-ai/dsh-attachment'
import LlmRuntime, { createAssistantMessage, createDeveloperMessage, createMessage, createToolResultMessage, createUserMessage, type ToolCallId } from '@deepseek-ai/dsh-llm'
import * as LlmPiAi from '@deepseek-ai/dsh-llm-pi-ai'
import { resolveProfiles } from '../src/config.ts'
import { canonicalJson, evictFilesApiCache, filesApiEndpoint, sessionsWarmEndpoint, toPiContext } from '../src/context.ts'
import { buildWarmSnapshot, SessionWarmController } from '../src/warm.ts'
import { assemble } from './assemble.ts'
import { closeMockServers, mockServer, textEvents } from './mock-server.ts'

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  Reflect.deleteProperty(globalThis, '__dshRecentWorkspaceFiles')
  await closeMockServers()
})

class VariantlessImageStore extends AttachmentStore {
  readonly imageLimits: ImageAttachmentLimits = {
    maxImageBytes: 64,
    maxImagesPerMessage: 4,
    maxMessageImageBytes: 256,
    maxImagePixels: 64,
    maxImageDimension: 16,
    mediaTypes: ['image/png'],
  }

  validateImage(_input: SaveImageAttachment): Promise<void> {
    return Promise.reject(new Error('not used'))
  }

  saveImage(_input: SaveImageAttachment): Promise<ImageAttachmentRef> {
    return Promise.reject(new Error('not used'))
  }

  readImage(ref: ImageAttachmentRef): Promise<StoredImageAttachment> {
    return Promise.resolve({ ref, data: Uint8Array.of(9, 8, 7, 6) })
  }

  override readImageRequest(value: ImageAttachmentRef): Promise<RequestImageAttachment> {
    return Promise.resolve({
      variantId: undefined as unknown as ImageVariantId,
      attachment: value,
      data: Uint8Array.of(9, 8, 7, 6),
      mediaType: value.mediaType,
      bytes: 4,
      width: value.width,
      height: value.height,
      depth: 'uchar',
      space: 'srgb',
      hasAlpha: true,
    })
  }
}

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

  it('resolves files API endpoints cleanly and caches uploads by content hash even without variantId', async () => {
    expect(filesApiEndpoint('http://127.0.0.1:8080/v1')).toBe('http://127.0.0.1:8080/v1/files')
    expect(filesApiEndpoint('http://127.0.0.1:8080/v1/')).toBe('http://127.0.0.1:8080/v1/files')
    expect(filesApiEndpoint('http://127.0.0.1:8080')).toBe('http://127.0.0.1:8080/v1/files')

    const baseUrl = 'http://127.0.0.1:18080/v1'
    const filesUrl = filesApiEndpoint(baseUrl)
    evictFilesApiCache(baseUrl)

    let uploads = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      uploads += 1
      return Promise.resolve(new Response(JSON.stringify({ id: `file_cached_${uploads}` }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }))
    })

    const ctx = new Context()
    const attachments = new VariantlessImageStore(ctx)
    const ref: ImageAttachmentRef = {
      attachmentId: brandString<AttachmentId>(`sha256:${'c'.repeat(64)}`),
      mediaType: 'image/png',
      bytes: 4,
      width: 2,
      height: 2,
    }
    const request = {
      provider: 'local',
      model: 'test',
      messages: [{ role: 'user' as const, content: [{ type: 'image' as const, attachment: ref }] }],
    }
    const imageCtx = {
      attachments,
      resolveImageAccess: () => ({ readonlyPath: '/tmp/image.png' }),
      filesUpload: { url: filesUrl, headers: {} },
    }

    const first = await toPiContext(request, imageCtx)
    const second = await toPiContext(request, imageCtx)
    expect(uploads).toBe(1)
    expect(first.messages[0]?.content).toContainEqual({ type: 'image', mimeType: 'image/png', data: 'strata-file://file_cached_1' })
    expect(second.messages[0]?.content).toContainEqual({ type: 'image', mimeType: 'image/png', data: 'strata-file://file_cached_1' })

    evictFilesApiCache(baseUrl)
    const third = await toPiContext(request, imageCtx)
    expect(uploads).toBe(2)
    expect(third.messages[0]?.content).toContainEqual({ type: 'image', mimeType: 'image/png', data: 'strata-file://file_cached_2' })
  })

  it('emits both X-Strata-Workspace and X-Strata-Active-Files headers when sendWorkspaceHeaders is enabled', async () => {
    vi.stubEnv('PI_TEST_KEY', 'test-key')
    ;(globalThis as { __dshRecentWorkspaceFiles?: { cwd?: string; files: readonly string[] } }).__dshRecentWorkspaceFiles = {
      cwd: '/workspace/demo',
      files: ['src/app.ts', 'src/index.ts'],
    }
    const server = await mockServer([{ events: textEvents }])
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(LlmPiAi, {
      providers: {
        local: {
          api: 'openai-completions',
          apiKeyEnv: 'PI_TEST_KEY',
          baseURL: server.url,
          sendWorkspaceHeaders: true,
          models: [{ id: 'test-model' }],
        },
      },
    })

    const result = await assemble(ctx, {
      provider: 'local',
      model: 'test-model',
      messages: [createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'model', provider: 'local', model: 'test-model' } })],
    })
    expect(result.message.content).toEqual([{ type: 'text', text: 'hello' }])
    expect(server.headers[0]?.['x-strata-workspace']).toBe('/workspace/demo')
    expect(server.headers[0]?.['x-strata-active-files']).toBe('src/app.ts,src/index.ts')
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

  it('triggers POST /v1/sessions/warm on session focus with debounce, streaming guard, and 404 negative cache', async () => {
    expect(sessionsWarmEndpoint('http://127.0.0.1:8080/v1')).toBe('http://127.0.0.1:8080/v1/sessions/warm')
    expect(sessionsWarmEndpoint('http://127.0.0.1:8080')).toBe('http://127.0.0.1:8080/v1/sessions/warm')

    const profiles = resolveProfiles({
      local: {
        api: 'openai-completions',
        baseURL: 'http://127.0.0.1:18081/v1',
        warmOnFocus: true,
        warmCooldownMs: 15_000,
        models: [{ id: 'test-model' }],
      },
    })
    expect(profiles.get('local')?.warmOnFocus).toBe(true)
    expect(profiles.get('local')?.warmCooldownMs).toBe(15_000)

    const warmer = new SessionWarmController()
    const snap = buildWarmSnapshot({
      provider: 'local',
      model: 'test-model',
      system: 'Be concise.',
      messages: [createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'model', provider: 'local', model: 'test-model' } })],
      tools: [
        { name: 'zeta', description: 'z', parameters: { type: 'object', properties: { b: { type: 'string' }, a: { type: 'number' } } } },
        { name: 'alpha', description: 'a', parameters: { type: 'object', properties: {} } },
      ],
    }, 'http://127.0.0.1:18081/v1', 'max')
    warmer.recordSnapshot('sess-1', snap)

    const sent: { url: string; body: Record<string, unknown> }[] = []
    let statusToReturn = 200
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const raw = typeof init?.body === 'string' ? init.body : '{}'
      sent.push({ url, body: JSON.parse(raw) as Record<string, unknown> })
      return Promise.resolve(new Response(JSON.stringify({ status: 'warmed', restored_tokens: 128 }), {
        status: statusToReturn,
        headers: { 'content-type': 'application/json' },
      }))
    })

    let clock = 100_000
    const resolveKey = (): Promise<string | undefined> => Promise.resolve('local-key')

    // 1. Skipped while actively streaming
    warmer.markStreamStart('sess-1')
    expect(await warmer.warm('sess-1', () => profiles, resolveKey, () => clock)).toBe(false)
    expect(sent).toHaveLength(0)
    warmer.markStreamEnd('sess-1')

    // 2. Fires canonical POST /v1/sessions/warm payload when idle
    expect(await warmer.warm('sess-1', () => profiles, resolveKey, () => clock)).toBe(true)
    expect(sent).toHaveLength(1)
    expect(sent[0]?.url).toBe('http://127.0.0.1:18081/v1/sessions/warm')
    expect(sent[0]?.body).toMatchObject({
      model: 'test-model',
      reasoning_effort: 'max',
      messages: [
        { role: 'system', content: 'Be concise.' },
        { role: 'user', content: 'hello' },
      ],
    })
    expect((sent[0]?.body['tools'] as { function: { name: string } }[]).map(t => t.function.name)).toEqual(['alpha', 'zeta'])

    // 3. Debounced within warmCooldownMs
    clock += 5_000
    expect(await warmer.warm('sess-1', () => profiles, resolveKey, () => clock)).toBe(false)
    expect(sent).toHaveLength(1)

    // 4. Negative-caches HTTP 404 for 10 minutes
    clock += 20_000
    statusToReturn = 404
    expect(await warmer.warm('sess-1', () => profiles, resolveKey, () => clock)).toBe(false)
    expect(sent).toHaveLength(2)

    clock += 60_000
    statusToReturn = 200
    expect(await warmer.warm('sess-1', () => profiles, resolveKey, () => clock)).toBe(false)
    expect(sent).toHaveLength(2)
  })

  it('preserves multi-turn system join, developer updates, assistant reasoning/tool_calls, and stops before images in buildWarmSnapshot', () => {
    const imgRef: ImageAttachmentRef = {
      attachmentId: brandString<AttachmentId>(`sha256:${'d'.repeat(64)}`),
      mediaType: 'image/png',
      bytes: 4,
      width: 2,
      height: 2,
    }
    const callId = brandString<ToolCallId>('call-read-1')
    const snap = buildWarmSnapshot({
      provider: 'local',
      model: 'test-model',
      system: 'Base prompt.',
      messages: [
        createMessage({ role: 'system', content: [{ type: 'text', text: 'Extra system.' }], source: { kind: 'system-prompt' } }),
        { role: 'user', content: [{ type: 'text', text: 'Read app.ts' }] },
        createDeveloperMessage({ content: [{ type: 'text', text: 'Runtime update.' }], source: { kind: 'test' } }),
        createAssistantMessage({
          content: [
            { type: 'reasoning', text: 'Need to inspect app.ts' },
            { type: 'tool-call', id: callId, name: 'read', arguments: '{"file_path":"app.ts"}' },
          ],
          source: { provider: 'local', model: 'test-model' },
        }),
        createToolResultMessage({ callId, isError: false, content: [{ type: 'text', text: 'export const x = 1' }] }),
        { role: 'user', content: [{ type: 'text', text: 'See screenshot' }, { type: 'image', attachment: imgRef }] },
        { role: 'user', content: [{ type: 'text', text: 'After image should not appear' }] },
      ],
    }, 'http://127.0.0.1:8080/v1', 'max')

    expect(snap.messages).toEqual([
      { role: 'system', content: 'Base prompt.\n\nExtra system.' },
      { role: 'user', content: 'Read app.ts' },
      { role: 'system', content: 'Runtime update.' },
      {
        role: 'assistant',
        content: '',
        reasoning_content: 'Need to inspect app.ts',
        tool_calls: [{ id: 'call-read-1', type: 'function', function: { name: 'read', arguments: '{"file_path":"app.ts"}' } }],
      },
      { role: 'tool', content: 'export const x = 1', tool_call_id: 'call-read-1' },
    ])
  })
})
