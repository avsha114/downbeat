// The plugin's status line. Claude Code keeps one per plugin and both mods write to it, so each sets its own part
// here and pins the line this returns: the checkpoint mod's notice while it stands, else the progress line. No $
// here: a hooks module follows $ only into functions of the same file, so each mod pins the line itself.
export type StatusPart = 'checkpoint' | 'progress'

const parts: Partial<Record<StatusPart, string>> = {}
let shown: string | undefined

/** Sets one mod's part; returns the line to pin when the line changed, or undefined when it already shows. */
export function statusLine(part: StatusPart, text: string | undefined): { text: string | undefined } | undefined {
  parts[part] = text
  const line = parts.checkpoint ?? parts.progress
  if (line === shown) return undefined
  shown = line
  return { text: line }
}
