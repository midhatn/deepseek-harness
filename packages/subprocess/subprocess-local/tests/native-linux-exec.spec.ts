import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { constants as osConstants, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  cleanupLinuxLaunchFiles,
  createLinuxLaunchFiles,
  readLinuxStartupError,
} from '../src/runner-protocol.ts'
import {
  linuxRunnerInvocation,
  resolveLinuxNativeExecInvocation,
  SUBPROCESS_RUNNER_ENV,
} from '../src/runner-launch.ts'

const tempDirs: string[] = []

afterEach(() => {
  vi.unstubAllEnvs()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe.skipIf(process.platform !== 'linux')('native Linux C subprocess launcher (#15978 & #16300)', () => {
  it('resolves the compiled native helper and honors DSH_SUBPROCESS_NATIVE_EXEC=0 fallback', () => {
    const nativeInv = resolveLinuxNativeExecInvocation()
    expect(nativeInv).toBeDefined()
    expect(nativeInv).toHaveLength(1)
    expect(nativeInv![0]).toMatch(/dsh-subprocess-exec$/u)
    expect(linuxRunnerInvocation()).toEqual(nativeInv)

    vi.stubEnv('DSH_SUBPROCESS_NATIVE_EXEC', '0')
    expect(resolveLinuxNativeExecInvocation()).toBeUndefined()
    expect(linuxRunnerInvocation()[0]).toBe(process.execPath)
  })

  it('consumes launch-request.json, restores cwd/env (including Unicode & escapes), and executes target via PATH', () => {
    const [helper] = resolveLinuxNativeExecInvocation()!
    const cwd = mkdtempSync(join(tmpdir(), 'dsh-native-exec-cwd-'))
    tempDirs.push(cwd)
    const files = createLinuxLaunchFiles({
      cwd,
      env: {
        PATH: '/usr/bin:/bin',
        QUOTE_VAL: 'a "quoted" \\ value\nline2',
        UTF8_VAL: 'café 🚀',
        EMPTY_VAL: '',
      },
      pipeFds: [0, 1, 2],
    })
    try {
      const res = spawnSync(helper, ['--', 'sh', '-c', 'pwd; printf "%s|%s|%s" "$QUOTE_VAL" "$UTF8_VAL" "$EMPTY_VAL"'], {
        encoding: 'utf8',
        env: { [SUBPROCESS_RUNNER_ENV]: files.requestPath },
      })
      expect(res.error).toBeUndefined()
      expect(res.status, res.stderr).toBe(0)
      expect(existsSync(files.requestPath)).toBe(false)
      expect(readLinuxStartupError(files.startupErrorPath)).toBeUndefined()
      const lines = res.stdout.split('\n')
      expect(lines[0]).toBe(cwd)
      expect(res.stdout).toContain('a "quoted" \\ value\nline2|café 🚀|')
    } finally {
      cleanupLinuxLaunchFiles(files)
    }
  })

  it('resets SIGPIPE & SIGXFSZ to SIG_DFL so piped commands exit cleanly with SIGPIPE instead of Broken pipe', () => {
    const [helper] = resolveLinuxNativeExecInvocation()!
    const files = createLinuxLaunchFiles({
      cwd: '/tmp',
      env: { PATH: '/usr/bin:/bin' },
      pipeFds: [0, 1, 2],
    })
    try {
      const statusRes = spawnSync(helper, ['--', '/bin/cat', '/proc/self/status'], {
        encoding: 'utf8',
        env: { [SUBPROCESS_RUNNER_ENV]: files.requestPath },
      })
      expect(statusRes.status, statusRes.stderr).toBe(0)
      const sigIgnMatch = /^SigIgn:\s+([0-9a-fA-F]+)$/m.exec(statusRes.stdout)
      expect(sigIgnMatch).not.toBeNull()
      const mask = BigInt(`0x${sigIgnMatch![1]!}`)
      expect(mask & (1n << BigInt(osConstants.signals.SIGPIPE - 1))).toBe(0n)
      expect(mask & (1n << BigInt(osConstants.signals.SIGXFSZ - 1))).toBe(0n)
    } finally {
      cleanupLinuxLaunchFiles(files)
    }

    const pipeFiles = createLinuxLaunchFiles({
      cwd: '/tmp',
      env: { PATH: '/usr/bin:/bin' },
      pipeFds: [0, 1, 2],
    })
    try {
      const pipeRes = spawnSync(helper, ['--', 'bash', '-c', 'set -o pipefail; yes | head -n 1 >/dev/null; echo "${PIPESTATUS[0]}:${PIPESTATUS[1]}"'], {
        encoding: 'utf8',
        env: { [SUBPROCESS_RUNNER_ENV]: pipeFiles.requestPath },
      })
      expect(pipeRes.stderr).toBe('')
      expect(pipeRes.stdout.trim()).toBe('141:0')
    } finally {
      cleanupLinuxLaunchFiles(pipeFiles)
    }
  })

  it('supports ENOEXEC fallback via /bin/sh and writes Node-shaped startup-error.json on ENOENT', () => {
    const [helper] = resolveLinuxNativeExecInvocation()!
    const dir = mkdtempSync(join(tmpdir(), 'dsh-native-exec-sh-'))
    tempDirs.push(dir)
    const scriptPath = join(dir, 'no-shebang.sh')
    writeFileSync(scriptPath, 'echo "fallback-ok:$1"\n', { mode: 0o755 })
    chmodSync(scriptPath, 0o755)

    const shFiles = createLinuxLaunchFiles({ cwd: dir, env: { PATH: '/usr/bin:/bin' }, pipeFds: [0, 1, 2] })
    try {
      const res = spawnSync(helper, ['--', scriptPath, 'arg1'], {
        encoding: 'utf8',
        env: { [SUBPROCESS_RUNNER_ENV]: shFiles.requestPath },
      })
      expect(res.status, res.stderr).toBe(0)
      expect(res.stdout.trim()).toBe('fallback-ok:arg1')
    } finally {
      cleanupLinuxLaunchFiles(shFiles)
    }

    const missFiles = createLinuxLaunchFiles({ cwd: dir, env: { PATH: '/usr/bin:/bin' }, pipeFds: [0, 1, 2] })
    try {
      const res = spawnSync(helper, ['--', 'definitely-missing-dsh-binary-xyz'], {
        encoding: 'utf8',
        env: { [SUBPROCESS_RUNNER_ENV]: missFiles.requestPath },
      })
      expect(res.status).toBe(127)
      expect(existsSync(missFiles.requestPath)).toBe(false)
      const err = readLinuxStartupError(missFiles.startupErrorPath)
      expect(err).toEqual({
        type: 'error',
        error: {
          name: 'Error',
          message: 'spawn definitely-missing-dsh-binary-xyz ENOENT',
          code: 'ENOENT',
          syscall: 'spawn definitely-missing-dsh-binary-xyz',
          path: 'definitely-missing-dsh-binary-xyz',
        },
      })
    } finally {
      cleanupLinuxLaunchFiles(missFiles)
    }
  })
})
