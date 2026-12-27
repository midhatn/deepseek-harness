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
    expect(resolved.speculativeCapture).toBe(true)
  })

  it('builds portable helper env without hardcoded user paths', () => {
    const resolved = Config({
      imageFormat: 'webp',
      snapVisionGrid: true,
      maxAccessibilityBytes: 32_768,
      dedupScreenshots: true,
      useXShm: true,
      useXTest: false,
      speculativeCapture: false,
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
    expect(env.DSH_CUA_SPECULATIVE_CAPTURE).toBe('0')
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

  it('verifies persistent XShm lock and SpeculativeCapturer invalidation, TTL, and Event join', () => {
    const script = [
      'import importlib.machinery, importlib.util, os, threading, time',
      'os.environ["DSH_CUA_DEDUP"] = "1"',
      'loader = importlib.machinery.SourceFileLoader("cua_helper_spec", os.environ["HELPER"])',
      'spec = importlib.util.spec_from_loader(loader.name, loader)',
      'mod = importlib.util.module_from_spec(spec)',
      'loader.exec_module(mod)',
      'assert hasattr(mod._XSHM, "_lock") and hasattr(mod._XSHM, "_ensure_buffer_locked") and hasattr(mod._XSHM, "close")',
      'seq = [1]',
      'gate = threading.Event(); gate.set()',
      'def cap(x, y, w, h): gate.wait(1.0); return mod._PILImage.new("RGB", (w, h), color=(15, 25, 35))',
      'sc = mod.SpeculativeCapturer(lambda: seq[0], capture_fn=cap, delay_ms=10, ttl_ms=250)',
      'b = {"x": 0, "y": 0, "width": 32, "height": 24}',
      'sc.schedule("w1", 1, (0, 0, 32, 24), b); time.sleep(0.05)',
      'hit = sc.consume("w1", 1, b)',
      'assert hit is not None and hit["pixelWidth"] == 32 and hit["imageHash"] is not None',
      'sc.schedule("w1", 1, (0, 0, 32, 24), b); time.sleep(0.05); seq[0] = 2',
      'assert sc.consume("w1", 2, b) is None',
      'gate.clear(); sc.schedule("w2", 2, (0, 0, 32, 24), b); time.sleep(0.02)',
      'assert not sc._xshm_idle.is_set()',
      'threading.Timer(0.02, gate.set).start()',
      'sc.wait_xshm_idle(0.5); assert sc._xshm_idle.is_set()',
      'assert sc.consume("w2", 2, b) is not None',
      'sc.close(); mod._PROTO_OUT.write("OK\\n"); mod._PROTO_OUT.flush()',
    ].join('\n')
    const out = execFileSync('python3', ['-c', script], {
      encoding: 'utf8',
      env: { ...process.env, HELPER: HELPER_PATH },
    })
    expect(out.trim()).toBe('OK')
  })

  it('supports png0 (zero-deflate lossless) and jpeg fast capture formats in config and helper', () => {
    const parsedPng0 = Config({ imageFormat: 'png0' })
    expect(parsedPng0.imageFormat).toBe('png0')
    expect(parsedPng0.jpegQuality).toBe(85)
    const parsedJpeg = Config({ imageFormat: 'jpeg', jpegQuality: 90 })
    expect(parsedJpeg.imageFormat).toBe('jpeg')
    expect(parsedJpeg.jpegQuality).toBe(90)
    const env = buildHelperEnv(parsedJpeg, {}, '/tmp/nonexistent-home')
    expect(env.DSH_CUA_IMAGE_FORMAT).toBe('jpeg')
    expect(env.DSH_CUA_JPEG_QUALITY).toBe('90')

    const script = [
      'import importlib.machinery, importlib.util, os',
      'os.environ["DSH_CUA_JPEG_QUALITY"] = "85"',
      'loader = importlib.machinery.SourceFileLoader("cua_helper_fmt", os.environ["HELPER"])',
      'spec = importlib.util.spec_from_loader(loader.name, loader)',
      'mod = importlib.util.module_from_spec(spec)',
      'loader.exec_module(mod)',
      'im = mod._PILImage.new("RGBA", (64, 48), color=(30, 60, 90, 255))',
      'b0, m0, w0, h0 = mod.encode_pil_image(im, "png0")',
      'assert m0 == "image/png" and w0 == 64 and h0 == 48 and b0.startswith(b"\\x89PNG")',
      'bj, mj, wj, hj = mod.encode_pil_image(im, "jpeg")',
      'assert mj == "image/jpeg" and wj == 64 and hj == 48 and bj.startswith(b"\\xff\\xd8\\xff")',
      'mod._PROTO_OUT.write("OK\\n"); mod._PROTO_OUT.flush()',
    ].join('\n')
    const out = execFileSync('python3', ['-c', script], {
      encoding: 'utf8',
      env: { ...process.env, HELPER: HELPER_PATH },
    })
    expect(out.trim()).toBe('OK')
  })
})
