export interface VitestStart {
  dir: string | null
  shellDir: string | null
  capped: 'cli' | 'config' | 'unknown' | false
  words: string[]
  argv: string[]
  config?: string
  configValue?: number
  override?: { variable: string; value: number }
  via?: string
}

export interface BashAnalysis {
  decision: 'allow' | 'deny'
  hits: VitestStart[]
}

export interface GuardSettings {
  enabled: boolean
  maxWorkers: number
}

export function analyzeBash(command: string, cwd: string, options?: { limit?: number }): BashAnalysis
export function guardSettings(cwd: string, environment?: NodeJS.ProcessEnv): GuardSettings
export function cappedCommand(hit: VitestStart, limit: number): string
export function uncappedReason(hit: VitestStart, limit: number): string
