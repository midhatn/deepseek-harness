/** Linux X11 + AT-SPI2 operation guidance for `@deepseek-ai/dsh-cua`. */
import { COMMON_GUIDANCE, PLATFORM_INPUT_NOTES } from '@deepseek-ai/dsh-cua/guidance'

const LINUX_INPUT_NOTES = [
  'Simulated mouse and keyboard input run at window level through XTest (libXtst) with xdotool/xclip fallback.',
  'Use Linux keyboard shortcuts: `ctrl` (not `command`) for copy (`ctrl+c`), paste (`ctrl+v`), select all (`ctrl+a`), address bar (`ctrl+l`), new tab (`ctrl+t`), save (`ctrl+s`), and `alt+F4` to close windows.',
].join(' ')

const LINUX_PLATFORM_RULES = [
  'You are operating a Linux X11 desktop through the native Computer Use application and window API (Wnck + AT-SPI2 + X11/MIT-SHM/XTest).',
  'Prefer reading the accessibility tree (`win.getAccessibilityTree()`) and invoking elements or clicking element IDs first; use `win.screenshot()` with screenshot-pixel or relative `[0..999]` coordinates when a canvas, terminal, or OpenGL viewport exposes few AT-SPI nodes.',
  'Batch deterministic action sequences inside one PTC program (`click` -> `typeText` -> `pressKey`, or multi-field form entry) before taking a single verification `getAccessibilityTree()` or `screenshot()`, rather than spending a full model turn per individual click or keystroke.',
  'Always verify the outcome of a batch of actions with a fresh `getAccessibilityTree()` or `screenshot()`.',
].join('\n')

const TREE_ADVICE: Record<'raw' | 'standalone', string> = {
  raw: 'In persistent PTC, capture a large tree with `const tree = await win.getAccessibilityTree()`. Filter its lines in memory, or save it with `await tools.write({ file_path: path, content: tree })` and search with `tools.grep`.',
  standalone: 'Capture a large tree with `const tree = await win.getAccessibilityTree()`. Filter its lines in memory and use `inspect` to display the matches you need.',
}

/**
 * Assemble Linux CUA prompt guidance for the active PTC program mode.
 * Follows the v0.4.0-alpha.2 `computer-use` runtime skill layout (API catalog first, platform rules after).
 * @param kind - Active PTC program execution mode (`raw` or `standalone`).
 * @param _systemInput - Whether explicit system pointer/keyboard input is enabled.
 * @returns Prompt guidance tailored to Linux X11 + AT-SPI2 desktops.
 */
export function linuxGuidance(kind: 'raw' | 'standalone', _systemInput = true): string {
  const catalog = COMMON_GUIDANCE.replace(PLATFORM_INPUT_NOTES, LINUX_INPUT_NOTES)
  return `${catalog}\n\n## Platform rules\n\n${LINUX_PLATFORM_RULES}\n\n${TREE_ADVICE[kind]}`
}
