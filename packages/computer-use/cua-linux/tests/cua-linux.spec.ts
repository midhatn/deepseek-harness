import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { buildHelperEnv, Config, name } from '../src/index.ts'
import { linuxGuidance } from '../src/guidance.ts'

const HELPER_PATH = resolve(fileURLToPath(new URL('../bin/dsh-cua-linux-helper', import.meta.url)))

describe('@deepseek-ai/dsh-cua-linux', () => {
  it('exports plugin identity and validated defaults', () => {
    expect(name).toBe('cua-linux')
    const resolved = Config({})
    expect(resolved.imageFormat).toBe('auto')
    expect(resolved.snapVisionGrid).toBe(false)
    expect(resolved.maxAccessibilityBytes).toBe(65_536)
    expect(resolved.dedupScreenshots).toBe(false)
    expect(resolved.useXShm).toBe(true)
    expect(resolved.useXTest).toBe(true)
  })

  it('builds portable helper env without hardcoded user paths', () => {
    const resolved = Config({
      imageFormat: 'webp',
      snapVisionGrid: true,
      maxAccessibilityBytes: 32_768,
      dedupScreenshots: true,
      useXShm: true,
      useXTest: false,
    })
    const env = buildHelperEnv(resolved, { PATH: '/usr/bin' }, '/nonexistent-home')
    expect(env.DISPLAY).toBe(':0')
    expect(env.PYTHONUNBUFFERED).toBe('1')
    expect(env.DSH_CUA_IMAGE_FORMAT).toBe('webp')
    expect(env.DSH_CUA_SNAP_V41).toBe('1')
    expect(env.DSH_CUA_AX_MAX_BYTES).toBe('32768')
    expect(env.DSH_CUA_DEDUP).toBe('1')
    expect(env.DSH_CUA_USE_XSHM).toBe('1')
    expect(env.DSH_CUA_USE_XTEST).toBe('0')
    expect(env.XAUTHORITY).toBeUndefined()
  })

  it('produces Linux keyboard + PTC batching guidance', () => {
    const raw = linuxGuidance('raw')
    expect(raw).toContain('Linux X11 desktop')
    expect(raw).toContain('ctrl+c')
    expect(raw).toContain('Batch deterministic action sequences')
    expect(raw).toContain('tools.write')
    const standalone = linuxGuidance('standalone')
    expect(standalone).toContain('inspect')
  })

  it('passes helper pure-Python --self-test (vision grid snap, dHash dedup, AX cap)', () => {
    const out = execFileSync('python3', [HELPER_PATH, '--self-test'], { encoding: 'utf8' })
    const parsed = JSON.parse(out.trim()) as { ok: boolean }
    expect(parsed.ok).toBe(true)
  })
})
