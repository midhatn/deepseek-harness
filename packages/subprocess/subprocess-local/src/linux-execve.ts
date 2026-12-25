/** Lazy libc execve, fcntl, and signal bindings used by the one-shot Linux bootstrap. */

import { constants as osConstants } from 'node:os'
import { getSystemErrorMessage, getSystemErrorName } from 'node:util'
import { SUBPROCESS_CONTROL_FD } from '@deepseek-ai/dsh-subprocess/control'
import { createLazyRequire } from '@deepseek-ai/dsh-lazy-require'

const requireKoffi = createLazyRequire<typeof import('koffi')['default']>('koffi', import.meta.url)

/** Replace the current process image while preserving the supplied argv and environment. */
export type LinuxExecve = (
  file: string,
  argv: string[],
  env: Record<string, string>,
  control?: 'pipe',
  pipeFds?: readonly number[],
) => never

type NativeExecve = (
  file: string,
  argv: Array<string | null>,
  envp: Array<string | null>,
) => number

type NativeFcntl = (fd: number, command: number, argument: number) => number
type NativeSignal = (signum: number, handler: number) => number

const STANDARD_FILE_DESCRIPTORS = [0, 1, 2] as const
const F_GETFD = 1
const F_SETFD = 2
const FD_CLOEXEC = 1
const F_GETFL = 3
const F_SETFL = 4
const O_NONBLOCK = 0x800
const SIG_DFL = 0
const SIG_ERR = -1
// Node.js sets SIGPIPE and SIGXFSZ to SIG_IGN; POSIX execve preserves SIG_IGN unless reset to SIG_DFL.
const RESET_IGNORED_SIGNALS = [
  osConstants.signals.SIGPIPE,
  osConstants.signals.SIGXFSZ,
].filter((sig): sig is number => typeof sig === 'number' && sig > 0)

let cachedExecve: LinuxExecve | undefined

function systemError(errno: number, syscall: string, path?: string): Error {
  const uvError = -errno
  const code = getSystemErrorName(uvError)
  const detail = getSystemErrorMessage(uvError)
  const subject = path === undefined ? syscall : `${syscall} '${path}'`
  const error = Object.assign(new Error(`${code}: ${detail}, ${subject}`), {
    code,
    errno: uvError,
    syscall,
  })
  return path === undefined ? error : Object.assign(error, { path })
}

/**
 * Load libc's execve, fcntl, and signal symbols on first use and retain the native bindings.
 * @returns a process-replacing execve operation that throws Node-style errors on failure.
 */
export function loadLinuxExecve(): LinuxExecve {
  if (cachedExecve !== undefined) return cachedExecve
  const koffi = requireKoffi()
  const libc = koffi.load(null)
  const nativeExecve = libc.func(
    'int execve(const char *pathname, const char **argv, const char **envp)',
  ) as NativeExecve
  const nativeFcntl = libc.func(
    'int fcntl(int fd, int cmd, int arg)',
  ) as NativeFcntl
  const nativeSignal = libc.func(
    'intptr_t signal(int signum, intptr_t handler)',
  ) as NativeSignal
  cachedExecve = (file, argv, env, control, pipeFds = []) => {
    const descriptors = control === 'pipe'
      ? [...STANDARD_FILE_DESCRIPTORS, SUBPROCESS_CONTROL_FD]
      : STANDARD_FILE_DESCRIPTORS
    for (const fd of descriptors) {
      const flags = nativeFcntl(fd, F_GETFD, 0)
      if (flags === -1) throw systemError(koffi.errno(), 'fcntl')
      if ((flags & FD_CLOEXEC) === 0) continue
      if (nativeFcntl(fd, F_SETFD, flags & ~FD_CLOEXEC) === -1) {
        throw systemError(koffi.errno(), 'fcntl')
      }
    }
    // F_SETFL changes the open file description in every process sharing it.
    // Only pipes created for this child are safe to make blocking for native targets.
    for (const fd of pipeFds) {
      const flags = nativeFcntl(fd, F_GETFL, 0)
      if (flags === -1) throw systemError(koffi.errno(), 'fcntl')
      if ((flags & O_NONBLOCK) !== 0 && nativeFcntl(fd, F_SETFL, flags & ~O_NONBLOCK) === -1) {
        throw systemError(koffi.errno(), 'fcntl')
      }
    }
    // Restore POSIX SIG_DFL for signals Node.js ignores (SIGPIPE, SIGXFSZ) right before execve;
    // restore previous dispositions if execve fails so Node error handling continues safely.
    const previousHandlers: Array<[number, number]> = []
    for (const signum of RESET_IGNORED_SIGNALS) {
      const prev = nativeSignal(signum, SIG_DFL)
      if (prev !== SIG_ERR) previousHandlers.push([signum, prev])
    }
    nativeExecve(
      file,
      [...argv, null],
      [...Object.entries(env).map(([key, value]) => `${key}=${value}`), null],
    )
    const execErrno = koffi.errno()
    for (const [signum, prev] of previousHandlers) {
      nativeSignal(signum, prev)
    }
    throw systemError(execErrno, 'execve', file)
  }
  return cachedExecve
}
