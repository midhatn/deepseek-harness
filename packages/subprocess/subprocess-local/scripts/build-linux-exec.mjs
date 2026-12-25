/**
 * Compile the minimal native Linux subprocess bootstrap (`dsh-subprocess-exec`)
 * when running on Linux with a C compiler available. Falls back silently to the
 * Node.js runner on non-Linux platforms or environments without a C compiler.
 */

import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

if (process.platform !== 'linux') process.exit(0)
if (process.env.DSH_SKIP_NATIVE_EXEC_BUILD === '1') process.exit(0)

const scriptDir = dirname(fileURLToPath(import.meta.url))
const pkgRoot = dirname(scriptDir)
const sourcePath = join(pkgRoot, 'native', 'dsh-subprocess-exec.c')
const outputDir = join(pkgRoot, 'lib')
const outputPath = join(outputDir, 'dsh-subprocess-exec')

if (!existsSync(sourcePath)) process.exit(0)

if (existsSync(outputPath)) {
  try {
    if (statSync(outputPath).mtimeMs >= statSync(sourcePath).mtimeMs) {
      chmodSync(outputPath, 0o755)
      process.exit(0)
    }
  } catch {
    // Rebuild on stat failure.
  }
}

mkdirSync(outputDir, { recursive: true })

const compilers = [process.env.CC, 'cc', 'gcc', 'clang'].filter((c) => typeof c === 'string' && c.length > 0)
const flags = ['-O2', '-std=c11', '-Wall', '-Wextra', '-Werror', '-o', outputPath, sourcePath]

for (const cc of compilers) {
  const result = spawnSync(cc, flags, { stdio: 'pipe', encoding: 'utf8' })
  if (result.error === undefined && result.status === 0) {
    chmodSync(outputPath, 0o755)
    process.exit(0)
  }
}
