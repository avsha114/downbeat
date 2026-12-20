export type ProtectedKind = 'Claude Code install' | 'Claude profile' | 'plugin install'

export interface ProtectedRoots {
  install: readonly string[]
  profile: readonly string[]
  plugin: readonly string[]
}

export interface ProtectedRoot {
  kind: ProtectedKind
  path: string
}

export interface GuardedCall {
  tool: string
  input: unknown
  cwd: string
  /**
   * HOME, which names the profiles to protect. While it is unset or not an absolute path, a call with a path it would
   * change, or with anything the guard cannot judge wherever it runs, is refused.
   */
  home: string | undefined
  loadRoots: () => ProtectedRoots
  /**
   * The downbeat exclusive wrapper's prefix the worker's VITEST line names. A command made of its words up to
   * `exclusive`, any `--wait <seconds>` and `--role <role>` pairs, `--` and a command is judged by that command, and so
   * is one that spells the prefix with a node or tsx on PATH, the prefix's own or a node_modules/.bin/tsx, loading only
   * tsx, and its script, literally or through a variable the call assigns.
   */
  exclusivePrefix?: string
  /**
   * The environment the worker's shell starts with, which the hook inherits: the variables a target may name and the
   * reach gate reads, with PATH the one its command lookups and the wrapper's node search. HOME comes from `home`, never
   * from it; a variable it lacks is empty or, to the reach gate, a value the shell may set from a profile. Defaults to
   * none.
   */
  env?: Readonly<Record<string, string | undefined>>
}

export function protectedPathDenial(call: GuardedCall): string | undefined
export function protectedRootSet(roots: ProtectedRoots, home: string | undefined): ProtectedRoot[]
/**
 * The absolute paths `command`, typed in `cwd`, could change, from every command it reads: none for a construct the
 * reader does not follow, which it reads past, nor for a word it cannot resolve.
 */
export function bashChangedPaths(command: string, cwd: string, home: string | undefined): string[]
