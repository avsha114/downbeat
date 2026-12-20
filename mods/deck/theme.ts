// The deck's colours, by what they mean, each a theme key of the person's theme, so contrast follows it. Metadata
// draws dim instead of in a colour. Every colour is paired with a glyph or a word wherever the deck uses it.
import type { ThemeKey } from 'claude-code'

export type ColorRole = 'merged' | 'pass' | 'running' | 'review' | 'repair' | 'attention' | 'stopped' | 'blocked' | 'blocker'

const ROLE_COLORS: Readonly<Record<ColorRole, ThemeKey>> = {
  merged: 'success',
  pass: 'success',
  running: 'claude',
  review: 'permission',
  repair: 'warning',
  attention: 'warning',
  stopped: 'warning',
  blocked: 'error',
  blocker: 'error',
}

export function colorOf(role: ColorRole): ThemeKey {
  return ROLE_COLORS[role]
}
