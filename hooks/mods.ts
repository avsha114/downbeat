// The plugin's hooks module, on Claude Code builds that load one: the checkpoint mod compacts and resumes the
// /orchestrate parent at the boundaries `downbeat.ts checkpoint` requests, the progress mod draws /downbeat-deck,
// and both write the plugin's one status line through mods/status-line.ts. A build or policy that loads no module
// leaves the checkpoint in fallback mode. The plugin option `deck` turns the progress mod's pane, band row, hint,
// toasts, native notifications and transcript folds off, and the option `folds` the transcript folds alone; neither
// ever turns off the checkpoint.
import type { Register } from 'claude-code'
import { registerCheckpoint } from '../mods/checkpoint/checkpoint.ts'
import { registerProgress } from '../mods/progress/progress.tsx'

export const register: Register = (on, options) => {
  registerCheckpoint(on)
  registerProgress(on, options)
}
