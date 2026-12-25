/**
 * Native Linux X11 + AT-SPI2 Computer Use provider for DeepSeek Harness (`@deepseek-ai/dsh-cua`).
 *
 * Plugs directly into DeepSeek Harness's shared `installCua` pipeline so Linux users get
 * the native Plugins -> Computer use UI, system permission status, per-app consent dialogs
 * with Freedesktop PNG icons, live Session Panel app activity, and the full `cua` object API
 * accelerated by in-process MIT-SHM (`libXext`) capture and XTest (`libXtst`) input dispatch.
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { installCua, type CuaConfig, type CuaStartupCapabilities } from '@deepseek-ai/dsh-cua'
import { CuaConfigFields } from '@deepseek-ai/dsh-cua/config'
import type { NativeChannel, NativeClientConfig } from '@deepseek-ai/dsh-cua/native-client'
import { linuxGuidance } from './guidance.ts'

const CAPABILITIES: CuaStartupCapabilities = {
  platform: 'linux',
  systemInput: true,
  methods: [
    'activate', 'click', 'drag', 'findApps', 'getActionSchema', 'getApp', 'getCapabilities',
    'getState', 'invoke', 'launchApp', 'listActions', 'listApps', 'listWindows', 'mouseMove',
    'paste', 'performAction', 'pressKey', 'screenshot', 'scroll', 'selectText', 'sendKeyEvent',
    'setValue', 'show', 'toggleMouse', 'typeText',
  ],
  appLevelAccessibility: true,
  keyboard: ['app', 'window'],
  browser: false,
  coordinateSpace: 'screenshot-pixels',
}

/** Loader identity of the Linux Computer Use provider. */
export const name = 'cua-linux'

/** Host services required by shared CUA execution. */
export const inject = ['computerUse', 'tools', 'systemPrompt', 'subprocess', 'agents']

/** Linux-specific capture, input, and context-efficiency tuning knobs. */
export interface LinuxCuaConfig extends CuaConfig {
  /** Capture format (`png` c1, `png0` zero-deflate lossless, `jpeg` fast lossy, `webp` lossless, `auto` -> `png`). */
  imageFormat: 'auto' | 'png' | 'png0' | 'jpeg' | 'webp'
  /** JPEG quality (50-98) used when `imageFormat` is `'jpeg'`. Defaults to `85`. */
  jpegQuality: number
  /** Snap screenshots to 42px vision-patch grid multiples while preserving exact native coordinate mapping. */
  snapVisionGrid: boolean
  /** Maximum byte size for a single AT-SPI2 accessibility tree response before clean truncation (`0` = unlimited). */
  maxAccessibilityBytes: number
  /** Enable 64-bit perceptual dHash screenshot deduplication metadata (masking taskbar clock strips). */
  dedupScreenshots: boolean
  /** Prefer in-process `libXext` MIT-SHM capture with automatic GDK fallback. */
  useXShm: boolean
  /** Prefer in-process `libXtst` XTest input dispatch with automatic `xdotool` fallback. */
  useXTest: boolean
  /** Enable X11-safe speculative post-action MIT-SHM screenshot pre-capture. */
  speculativeCapture: boolean
}

/** Validated configuration schema for the Linux CUA provider. */
export const Config = Schema.object({
  ...CuaConfigFields,
  maxElements: CuaConfigFields.maxElements.max(10_000).default(5000),
  maxDepth: CuaConfigFields.maxDepth.max(100).default(50),
  imageFormat: Schema.union([Schema.const('auto'), Schema.const('png'), Schema.const('png0'), Schema.const('jpeg'), Schema.const('webp')]).default('auto'),
  jpegQuality: Schema.number().step(1).min(50).max(98).default(85),
  snapVisionGrid: Schema.boolean().default(false),
  maxAccessibilityBytes: Schema.number().step(1).min(0).default(65_536),
  dedupScreenshots: Schema.boolean().default(false),
  useXShm: Schema.boolean().default(true),
  useXTest: Schema.boolean().default(true),
  speculativeCapture: Schema.boolean().default(true),
}) satisfies Schema<Record<string, unknown>, LinuxCuaConfig>

/**
 * Construct the environment passed to `dsh-cua-linux-helper` without hardcoded user paths.
 * @param config - Validated Linux provider options.
 * @param baseEnv - Base process environment (defaults to `process.env`).
 * @param homeDir - User home directory used to discover `~/.Xauthority`.
 * @returns Environment map for the spawned Linux helper process.
 */
export function buildHelperEnv(
  config: Pick<LinuxCuaConfig, 'imageFormat' | 'snapVisionGrid' | 'maxAccessibilityBytes' | 'dedupScreenshots' | 'useXShm' | 'useXTest' | 'speculativeCapture'> & { jpegQuality?: number },
  baseEnv: NodeJS.ProcessEnv = process.env,
  homeDir: string = homedir(),
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    DISPLAY: baseEnv.DISPLAY || ':0',
    PYTHONUNBUFFERED: '1',
    DSH_CUA_IMAGE_FORMAT: config.imageFormat,
    DSH_CUA_JPEG_QUALITY: String(config.jpegQuality ?? 85),
    DSH_CUA_SNAP_V41: config.snapVisionGrid ? '1' : '0',
    DSH_CUA_AX_MAX_BYTES: String(config.maxAccessibilityBytes),
    DSH_CUA_DEDUP: config.dedupScreenshots ? '1' : '0',
    DSH_CUA_USE_XSHM: config.useXShm ? '1' : '0',
    DSH_CUA_USE_XTEST: config.useXTest ? '1' : '0',
    DSH_CUA_SPECULATIVE_CAPTURE: config.speculativeCapture ? '1' : '0',
  }
  if (!env.XAUTHORITY) {
    const defaultXauth = join(homeDir, '.Xauthority')
    if (existsSync(defaultXauth)) env.XAUTHORITY = defaultXauth
  }
  return env
}

function createStdioNativeChannel(
  config: LinuxCuaConfig,
  nativeConfig: NativeClientConfig,
): NativeChannel {
  const child = spawn(nativeConfig.helperPath, [], {
    cwd: nativeConfig.cwd,
    env: buildHelperEnv(config),
    stdio: ['pipe', 'pipe', 'pipe'],
  })

  // Drain stderr continuously so diagnostic messages never stall the helper pipe.
  child.stderr.on('data', () => {})

  let settled = false
  let resolveDone!: () => void
  let rejectDone!: (error: Error) => void
  const done = new Promise<void>((res, rej) => {
    resolveDone = res
    rejectDone = rej
  })
  done.catch(() => {})

  child.once('error', (error) => {
    if (!settled) {
      settled = true
      rejectDone(error)
    }
  })

  child.once('close', (code, sig) => {
    if (!settled) {
      settled = true
      if (code === 0 || sig === 'SIGTERM' || sig === 'SIGINT') resolveDone()
      else rejectDone(new Error(`dsh-cua-linux-helper exited with code=${String(code)} signal=${String(sig)}`))
    }
  })

  let closing = false
  let killTimer: NodeJS.Timeout | undefined
  const close = (): void => {
    if (closing) return
    closing = true
    try { child.stdin.end() } catch {}
    killTimer = setTimeout(() => {
      try { child.kill('SIGTERM') } catch {}
      setTimeout(() => { try { child.kill('SIGKILL') } catch {} }, 1500).unref()
    }, Math.min(nativeConfig.graceMs, 3000))
    killTimer.unref()
  }

  const waitForClose = async (): Promise<void> => {
    close()
    try { await done } catch {}
    if (killTimer !== undefined) clearTimeout(killTimer)
  }

  return {
    stdin: child.stdin,
    stdout: child.stdout,
    done,
    close,
    waitForClose,
  }
}

/**
 * Install the native Linux X11 + AT-SPI2 Computer Use provider on the Cordis context.
 * @param ctx - Owning provider context.
 * @param config - Validated helper override, operation bounds, and Linux performance options.
 */
export function apply(ctx: Context, config: LinuxCuaConfig): void {
  const defaultHelper = resolve(fileURLToPath(new URL('../bin/dsh-cua-linux-helper', import.meta.url)))
  const helperPath = config.helperPath ?? defaultHelper
  if (!isAbsolute(helperPath)) {
    throw new Error('Linux CUA helperPath must be absolute')
  }

  installCua(ctx, config, {
    helperPath,
    createChannel: (_owner, nativeConfig) => createStdioNativeChannel(config, nativeConfig),
    heldInputState: true,
    acceptsPidSelector: true,
    capabilities: CAPABILITIES,
    getGuidance: (kind, systemInput) => linuxGuidance(kind, systemInput),
    permissionParameters: (_method, permission) => ({ permission }),
  })
}
