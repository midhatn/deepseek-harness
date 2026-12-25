import { afterEach, describe, expect, it, vi } from 'vitest'

/** Every dispatcher this suite's mocked undici constructed, in construction order. */
const constructed = vi.hoisted(() => [] as { kind: string; options: Record<string, unknown> }[])

vi.mock('undici', () => {
  class StubDispatcher {
    readonly dispatches: Array<{ origin?: unknown; path: string }> = []
    dispatch(opts: { origin?: unknown; path: string }): boolean {
      this.dispatches.push({ origin: opts.origin, path: opts.path })
      return true
    }
    async close(): Promise<void> {}
    async destroy(): Promise<void> {}
  }
  class Agent extends StubDispatcher {
    constructor(options: Record<string, unknown>) {
      super()
      constructed.push({ kind: 'Agent', options })
    }
  }
  class Pool extends StubDispatcher {
    constructor(_origin: unknown, options: Record<string, unknown>) {
      super()
      constructed.push({ kind: 'Pool', options })
    }
  }
  class ProxyAgent extends StubDispatcher {
    constructor(options: Record<string, unknown>) {
      super()
      constructed.push({ kind: 'ProxyAgent', options })
    }
  }
  const dispatcher = new StubDispatcher()
  return {
    Agent,
    Pool,
    ProxyAgent,
    getGlobalDispatcher: () => dispatcher,
    setGlobalDispatcher: () => undefined,
  }
})

import { createRouteDispatcher, installProxyFromEnvironment, isControlRpcPath, UDS_CONTROL_POOL_CONNECTIONS } from '../src/index.ts'

/** A launch environment with exactly the proxy names a case wants. */
function env(values: Record<string, string>): { get(name: string): { value: string } | undefined } {
  return { get: name => (name in values ? { value: values[name] as string } : undefined) }
}

function lastOf(kind: string): { kind: string; options: Record<string, unknown> } | undefined {
  return constructed.filter(entry => entry.kind === kind).at(-1)
}

afterEach(() => {
  constructed.length = 0
  vi.unstubAllEnvs()
})

describe('HTTP/2 is opt-out, not the default', () => {
  it('keeps undici\'s HTTP/2 default when installation carries no override', async () => {
    const dispose = await installProxyFromEnvironment(env({ HTTP_PROXY: 'http://127.0.0.1:9' }), () => undefined)
    try {
      expect(lastOf('Agent')?.options.allowH2).toBeUndefined()
    } finally {
      await dispose()
    }
  })

  it('pins an installed dispatcher to HTTP/1.1 when the caller passes allowH2 false', async () => {
    const dispose = await installProxyFromEnvironment(
      env({ HTTPS_PROXY: 'http://127.0.0.1:9' }),
      () => undefined,
      { allowH2: false },
    )
    try {
      const agent = lastOf('Agent')
      expect(agent?.options.allowH2).toBe(false)
      const factory = agent?.options.factory as (origin: string, options: Record<string, unknown>) => unknown
      factory('https://proxied.test', {})
      factory('http://direct.test', {})
      expect(lastOf('ProxyAgent')?.options.allowH2).toBe(false)
      expect(lastOf('Pool')?.options.allowH2).toBe(false)
    } finally {
      await dispose()
    }
  })

  it('builds a per-request dispatcher pinned to HTTP/1.1', async () => {
    const dispatcher = await createRouteDispatcher(env({ HTTPS_PROXY: 'http://127.0.0.1:9' }), { allowH2: false })
    try {
      const agent = lastOf('Agent')
      expect(agent?.options.allowH2).toBe(false)
      const factory = agent?.options.factory as (origin: string, options: Record<string, unknown>) => unknown
      factory('https://proxied.test', {})
      factory('http://direct.test', {})
      expect(lastOf('ProxyAgent')?.options.allowH2).toBe(false)
      expect(lastOf('Pool')?.options.allowH2).toBe(false)
    } finally {
      await dispatcher.close()
    }
  })

  it('keeps HTTP/2 enabled when the caller opts in', async () => {
    const proxied = await createRouteDispatcher(env({ HTTPS_PROXY: 'http://127.0.0.1:9' }), { allowH2: true })
    try {
      expect(lastOf('Agent')?.options.allowH2).toBe(true)
      const factory = lastOf('Agent')?.options.factory as (origin: string, options: Record<string, unknown>) => unknown
      factory('https://proxied.test', {})
      expect(lastOf('ProxyAgent')?.options.allowH2).toBe(true)
    } finally {
      await proxied.close()
    }
    const direct = await createRouteDispatcher(env({}), { allowH2: true })
    try {
      expect(lastOf('Agent')?.options.allowH2).toBe(true)
    } finally {
      await direct.close()
    }
  })

  it('pins a direct per-request dispatcher to HTTP/1.1', async () => {
    const dispatcher = await createRouteDispatcher(env({}), { allowH2: false })
    try {
      expect(lastOf('Agent')?.options.allowH2).toBe(false)
    } finally {
      await dispatcher.close()
    }
  })

  it('keeps undici\'s HTTP/2 default for a direct per-request dispatcher', async () => {
    const dispatcher = await createRouteDispatcher(env({}))
    try {
      expect(lastOf('Agent')?.options.allowH2).toBeUndefined()
      expect(lastOf('Agent')?.options).toMatchObject({ headersTimeout: 0, bodyTimeout: 0, connections: 256, connect: { noDelay: true } })
    } finally {
      await dispatcher.close()
    }
  })

  it('pins the direct dispatcher of a policy layered over an installed proxy', async () => {
    const disposeOuter = await installProxyFromEnvironment(env({ HTTP_PROXY: 'http://127.0.0.1:9' }), () => undefined)
    try {
      const disposeLayered = await installProxyFromEnvironment(env({}), () => undefined, { allowH2: false })
      try {
        expect(constructed.at(-1)).toMatchObject({ kind: 'Agent', options: { allowH2: false, headersTimeout: 0, bodyTimeout: 0, connections: 256 } })
      } finally {
        await disposeLayered()
      }
    } finally {
      await disposeOuter()
    }
  })

  it('scopes DSH_HTTP_UNIX_SOCKET strictly to loopback http origins without hijacking remote or https traffic', async () => {
    vi.stubEnv('DSH_HTTP_UNIX_SOCKET', '/tmp/local-llm.sock')
    const dispatcher = await createRouteDispatcher(env({}))
    try {
      const agent = lastOf('Agent')
      expect((agent?.options.connect as Record<string, unknown> | undefined)?.socketPath).toBeUndefined()
      const factory = agent?.options.factory as (origin: string, options: Record<string, unknown>) => unknown

      factory('http://127.0.0.1:8080', {})
      expect(lastOf('Pool')?.options.connect).toEqual({ noDelay: true, socketPath: '/tmp/local-llm.sock' })

      factory('http://localhost:8080', {})
      expect(lastOf('Pool')?.options.connect).toEqual({ noDelay: true, socketPath: '/tmp/local-llm.sock' })

      factory('http://[::1]:8080', {})
      expect(lastOf('Pool')?.options.connect).toEqual({ noDelay: true, socketPath: '/tmp/local-llm.sock' })

      factory('https://api.deepseek.com', {})
      expect(lastOf('Pool')?.options.connect).toEqual({ noDelay: true })

      factory('https://127.0.0.1:8443', {})
      expect(lastOf('Pool')?.options.connect).toEqual({ noDelay: true })

      factory('http://example.com', {})
      expect(lastOf('Pool')?.options.connect).toEqual({ noDelay: true })
    } finally {
      await dispatcher.close()
    }
  })

  it('honors DSH_HTTP_UNIX_ORIGIN allowlist when DSH_HTTP_UNIX_SOCKET is set', async () => {
    vi.stubEnv('DSH_HTTP_UNIX_SOCKET', '/tmp/local-llm.sock')
    vi.stubEnv('DSH_HTTP_UNIX_ORIGIN', 'http://127.0.0.1:8080')
    const dispatcher = await createRouteDispatcher(env({ HTTPS_PROXY: 'http://127.0.0.1:9' }))
    try {
      const factory = lastOf('Agent')?.options.factory as (origin: string, options: Record<string, unknown>) => unknown

      factory('http://127.0.0.1:8080', {})
      expect(lastOf('Pool')?.options.connect).toEqual({ noDelay: true, socketPath: '/tmp/local-llm.sock' })

      factory('http://127.0.0.1:9090', {})
      expect(lastOf('Pool')?.options.connect).toEqual({ noDelay: true })

      factory('https://api.deepseek.com', {})
      expect((lastOf('ProxyAgent')?.options.connect as Record<string, unknown> | undefined)?.socketPath).toBeUndefined()
    } finally {
      await dispatcher.close()
    }
  })

  it('routes short UDS control RPCs to a dedicated compact pool while keeping 256 connections for SSE streams', async () => {
    expect(isControlRpcPath('/v1/sessions/warm')).toBe(true)
    expect(isControlRpcPath('/v1/files')).toBe(true)
    expect(isControlRpcPath('/v1/files/abc123')).toBe(true)
    expect(isControlRpcPath('/health')).toBe(true)
    expect(isControlRpcPath('/count_tokens')).toBe(true)
    expect(isControlRpcPath('/v1/models?limit=10')).toBe(true)
    expect(isControlRpcPath('/v1/chat/completions')).toBe(false)
    expect(isControlRpcPath('/v1/responses')).toBe(false)
    expect(isControlRpcPath('/v1/messages')).toBe(false)

    vi.stubEnv('DSH_HTTP_UNIX_SOCKET', '/tmp/local-llm.sock')
    const dispatcher = await createRouteDispatcher(env({}))
    try {
      // Only the 256-conn streaming Agent exists before any control RPC hits UDS.
      expect(constructed.filter(entry => entry.kind === 'Agent')).toHaveLength(1)
      expect(lastOf('Agent')?.options.connections).toBe(256)

      // Streaming request stays on the 256-connection streaming Agent.
      dispatcher.dispatch({ origin: 'http://127.0.0.1:8080', path: '/v1/chat/completions', method: 'POST' }, {})
      expect(constructed.filter(entry => entry.kind === 'Agent')).toHaveLength(1)

      // Control RPC lazily constructs the compact UDS control Agent (default 24 connections).
      dispatcher.dispatch({ origin: 'http://127.0.0.1:8080', path: '/v1/sessions/warm', method: 'POST' }, {})
      const agents = constructed.filter(entry => entry.kind === 'Agent')
      expect(agents).toHaveLength(2)
      expect(agents[1]!.options.connections).toBe(UDS_CONTROL_POOL_CONNECTIONS)
      const controlFactory = agents[1]!.options.factory as (origin: string, options: Record<string, unknown>) => unknown
      controlFactory('http://127.0.0.1:8080', {})
      expect(lastOf('Pool')?.options).toMatchObject({
        connections: UDS_CONTROL_POOL_CONNECTIONS,
        connect: { noDelay: true, socketPath: '/tmp/local-llm.sock' },
      })
    } finally {
      await dispatcher.close()
    }
  })

  it('honors DSH_HTTP_UDS_CONTROL_CONNECTIONS override for the compact UDS control pool', async () => {
    vi.stubEnv('DSH_HTTP_UNIX_SOCKET', '/tmp/local-llm.sock')
    vi.stubEnv('DSH_HTTP_UDS_CONTROL_CONNECTIONS', '16')
    const dispatcher = await createRouteDispatcher(env({}))
    try {
      dispatcher.dispatch({ origin: 'http://127.0.0.1:8080', path: '/v1/files', method: 'POST' }, {})
      const agents = constructed.filter(entry => entry.kind === 'Agent')
      expect(agents).toHaveLength(2)
      expect(agents[1]!.options.connections).toBe(16)
    } finally {
      await dispatcher.close()
    }
  })
})
