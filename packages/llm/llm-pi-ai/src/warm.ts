/**
 * Opt-in `POST /v1/sessions/warm` focus pre-warmer for local inference servers.
 *
 * When a user opens or focuses a session in the UI, sends a fast fire-and-forget warm request
 * reusing the canonical serialized prompt prefix (`model`, `messages`, `tools`, `reasoning_effort`)
 * with zero image disk reads or uploads so the server stages L2 Host-RAM KV slots before prompt submit.
 */
import type { GenerateOptions, RequestMessage } from '@deepseek-ai/dsh-llm'
import type { ResolvedPiAiProviderProfile } from './config.ts'
import { canonicalToolsOf, sessionsWarmEndpoint } from './context.ts'

declare module '@deepseek-ai/cordis' {
  interface Events {
    /** Non-blocking hint emitted when a client opens or focuses a Session. */
    'session/focused'(payload: { readonly sessionId: string }): void
  }
}

export interface WarmMessagePayload {
  readonly role: 'system' | 'user' | 'assistant' | 'tool'
  readonly content: string
  readonly tool_call_id?: string
}

export interface WarmToolPayload {
  readonly type: 'function'
  readonly function: {
    readonly name: string
    readonly description: string
    readonly parameters: Record<string, unknown>
  }
}

export interface WarmSessionSnapshot {
  readonly provider: string
  readonly model: string
  readonly baseUrl: string
  readonly messages: readonly WarmMessagePayload[]
  readonly tools?: readonly WarmToolPayload[]
  readonly reasoningEffort?: string
  readonly surfaceLen: number
}

const MAX_WARM_SNAPSHOTS = 64
const NEGATIVE_CACHE_TTL_MS = 10 * 60_000
const WARM_TIMEOUT_MS = 3_000

function textFromMessage(message: RequestMessage): string {
  const parts: string[] = []
  for (const block of message.content) {
    if (block.type === 'text' && block.text.length > 0) parts.push(block.text)
  }
  return parts.join('\n')
}

/**
 * Project a live request into a lightweight text-only warm snapshot without touching image storage
 * or retaining raw binary image buffers in memory.
 */
export function buildWarmSnapshot(
  options: GenerateOptions,
  baseUrl: string,
  reasoningEffort?: string,
): WarmSessionSnapshot {
  const messages: WarmMessagePayload[] = []
  if (options.system !== undefined && options.system.length > 0) {
    messages.push({ role: 'system', content: options.system })
  }
  for (const msg of options.messages) {
    if (msg.role === 'developer') continue
    const text = textFromMessage(msg)
    if (msg.role === 'tool') {
      messages.push({ role: 'tool', content: text, tool_call_id: String(msg.toolCallId) })
      continue
    }
    if (text.length === 0) continue
    messages.push({ role: msg.role, content: text })
  }
  const canonical = canonicalToolsOf(options)
  const tools = canonical === undefined || canonical.length === 0
    ? undefined
    : canonical.map(tool => ({
      type: 'function' as const,
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters as Record<string, unknown>,
      },
    }))
  return {
    provider: options.provider,
    model: options.model,
    baseUrl,
    messages,
    ...tools === undefined ? {} : { tools },
    ...reasoningEffort === undefined || reasoningEffort === 'off' ? {} : { reasoningEffort },
    surfaceLen: options.messages.length,
  }
}

/** Bounded session focus pre-warmer with debounce, streaming guard, and 404/405 negative cache. */
export class SessionWarmController {
  private readonly snapshots = new Map<string, WarmSessionSnapshot>()
  private readonly activeStreams = new Set<string>()
  private readonly lastWarmed = new Map<string, { readonly surfaceLen: number; readonly at: number }>()
  private readonly unsupportedUntil = new Map<string, number>()

  recordSnapshot(sessionId: string, snapshot: WarmSessionSnapshot): void {
    this.snapshots.delete(sessionId)
    this.snapshots.set(sessionId, snapshot)
    while (this.snapshots.size > MAX_WARM_SNAPSHOTS) {
      const oldest = this.snapshots.keys().next().value
      if (oldest === undefined) break
      this.snapshots.delete(oldest)
    }
  }

  markStreamStart(sessionId: string): void {
    this.activeStreams.add(sessionId)
  }

  markStreamEnd(sessionId: string): void {
    this.activeStreams.delete(sessionId)
  }

  /** Send a best-effort non-blocking `POST /v1/sessions/warm` request when eligible. */
  async warm(
    sessionId: string,
    profiles: () => ReadonlyMap<string, ResolvedPiAiProviderProfile>,
    resolveApiKey: (provider: string, profile: ResolvedPiAiProviderProfile) => Promise<string | undefined>,
    now: () => number = Date.now,
  ): Promise<boolean> {
    if (this.activeStreams.has(sessionId)) return false
    const snap = this.snapshots.get(sessionId)
    if (snap === undefined || snap.messages.length === 0) return false
    const profile = profiles().get(snap.provider)
    if (profile?.warmOnFocus !== true || !snap.baseUrl) return false

    const ts = now()
    const blockedUntil = this.unsupportedUntil.get(snap.baseUrl)
    if (blockedUntil !== undefined && ts < blockedUntil) return false

    const prev = this.lastWarmed.get(sessionId)
    if (prev !== undefined && prev.surfaceLen === snap.surfaceLen && ts - prev.at < profile.warmCooldownMs) {
      return false
    }
    this.lastWarmed.set(sessionId, { surfaceLen: snap.surfaceLen, at: ts })

    let apiKey: string | undefined
    try {
      apiKey = await resolveApiKey(snap.provider, profile)
    } catch {
      return false
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...profile.headers,
      ...apiKey ? { Authorization: `Bearer ${apiKey}`, 'x-api-key': apiKey } : {},
    }
    const body = JSON.stringify({
      model: snap.model,
      messages: snap.messages,
      ...snap.tools === undefined ? {} : { tools: snap.tools },
      ...snap.reasoningEffort === undefined ? {} : { reasoning_effort: snap.reasoningEffort },
    })

    try {
      const res = await fetch(sessionsWarmEndpoint(snap.baseUrl), {
        method: 'POST',
        headers,
        body,
        signal: AbortSignal.timeout(WARM_TIMEOUT_MS),
      })
      if (res.status === 404 || res.status === 405) {
        this.unsupportedUntil.set(snap.baseUrl, now() + NEGATIVE_CACHE_TTL_MS)
        return false
      }
      return res.ok
    } catch {
      return false
    }
  }
}
