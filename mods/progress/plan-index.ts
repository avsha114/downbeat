// Reads only what the pane needs from a Downbeat v2 plan snapshot (plan.yaml or
// plan-revision-*.yaml): each stage's id, title, dependsOn and files. The
// hooks environment has no YAML library, so this reads the block layout the
// planner writes, at whatever indentation the `stages:` list uses: `- key:`
// items, fields two columns in, flow `[a, b]` or block `- a` lists, plain,
// quoted or folded titles over several lines. Anything else answers
// undefined, and the caller falls back to journal order. For prompt
// completion it also reads a plan file's top-level name, and for the deck each
// stage's brief, acceptance, files and checks (planDetails).
import type { DownbeatProgressPlanCheck, DownbeatProgressPlanDetail } from './types.ts'

export type PlanStage = { id: string; title: string; dependsOn: string[]; files: string[] }

type Draft = { id?: string; title?: string; dependsOn?: string[]; files?: string[] }

const unquote = (value: string): string => {
  const text = value.trim()
  if (text.length >= 2 && text.startsWith("'") && text.endsWith("'")) return text.slice(1, -1).replace(/''/g, "'")
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) return text.slice(1, -1).replace(/\\"/g, '"')
  return text
}

const flowList = (value: string): string[] | undefined => {
  const match = /^\[(.*)\]\s*(#.*)?$/.exec(value.trim())
  if (!match) return undefined
  const inner = match[1]?.trim() ?? ''
  return inner === '' ? [] : inner.split(',').map(unquote).filter(item => item !== '')
}

const indentOf = (line: string): number => line.length - line.trimStart().length

export function planStages(source: string): PlanStage[] | undefined {
  const lines = source.split('\n')
  const start = lines.findIndex(line => /^stages:\s*(#.*)?$/.test(line))
  if (start < 0) return undefined
  const body: string[] = []
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === '' || /^\s*#/.test(line)) continue
    if (/^\S/.test(line) && !line.startsWith('- ')) break
    body.push(line)
  }
  const first = body.find(line => /^ *- /.test(line))
  if (first === undefined) return undefined
  const itemIndent = indentOf(first)
  const fieldIndent = itemIndent + 2
  const stages: PlanStage[] = []
  let current: Draft | undefined
  let listKey: 'dependsOn' | 'files' | undefined
  let titleRaw: string | undefined
  let isTitleOpen = false

  const closeTitle = (): void => {
    if (current && titleRaw !== undefined) current.title = unquote(titleRaw)
    titleRaw = undefined
    isTitleOpen = false
  }
  const closeItem = (): boolean => {
    closeTitle()
    if (!current) return true
    if (current.id === undefined || current.dependsOn === undefined) return false
    stages.push({ id: current.id, title: current.title ?? current.id, dependsOn: current.dependsOn, files: current.files ?? [] })
    current = undefined
    return true
  }
  const setField = (key: string, rawValue: string): boolean => {
    if (!current) return false
    const value = rawValue.trim()
    listKey = undefined
    if (key === 'id') current.id = unquote(value)
    else if (key === 'title') {
      isTitleOpen = true
      titleRaw = /^[>|][-+]?$/.test(value) ? undefined : value
    } else if (key === 'dependsOn' || key === 'files') {
      if (value === '') {
        current[key] = []
        listKey = key
      } else {
        const list = flowList(value)
        if (!list) return false
        current[key] = list
      }
    }
    return true
  }

  for (const line of body) {
    const indent = indentOf(line)
    const text = line.trim()
    if (indent === itemIndent && text.startsWith('- ')) {
      const field = /^- ([A-Za-z]+):(.*)$/.exec(text)
      if (!field || !closeItem()) return undefined
      current = {}
      if (!setField(field[1] ?? '', field[2] ?? '')) return undefined
      continue
    }
    if (indent === fieldIndent && !text.startsWith('- ')) {
      const field = /^([A-Za-z]+):(.*)$/.exec(text)
      if (!field) return undefined
      closeTitle()
      if (!setField(field[1] ?? '', field[2] ?? '')) return undefined
      continue
    }
    if (listKey && current && text.startsWith('- ') && (indent === fieldIndent || indent === fieldIndent + 2)) {
      current[listKey]?.push(unquote(text.slice(2)))
      continue
    }
    if (isTitleOpen && indent > fieldIndent) {
      titleRaw = titleRaw === undefined ? text : `${titleRaw} ${text}`
      continue
    }
    if (indent <= fieldIndent) listKey = undefined
  }
  if (!closeItem()) return undefined
  const ids = new Set(stages.map(stage => stage.id))
  if (stages.length === 0 || ids.size !== stages.length) return undefined
  if (stages.some(stage => stage.dependsOn.some(id => !ids.has(id)))) return undefined
  return stages
}

/** The pattern plan.ts holds a plan's name to. */
const PLAN_NAME = /^[a-z][a-z0-9-]{0,63}$/
const DOWNBEAT_V2_LINE = /^downbeat:\s*2\s*(?:#.*)?$/
const NAME_LINE = /^name:(?:\s|$)/

/**
 * A Downbeat v2 plan's name: the top-level `name:` of a file with a top-level `downbeat: 2` line, when it is a name
 * plan.ts accepts. Undefined for any other file.
 */
export function planName(source: string): string | undefined {
  const lines = source.split(/\r?\n/)
  if (!lines.some(line => DOWNBEAT_V2_LINE.test(line))) return undefined
  const nameLine = lines.find(line => NAME_LINE.test(line))
  if (nameLine === undefined) return undefined
  const name = unquote(nameLine.slice('name:'.length).replace(/\s+#.*$/, ''))
  return PLAN_NAME.test(name) ? name : undefined
}

/**
 * What the deck shows of a plan beyond its stage graph: each stage's brief, acceptance, files and checks, and the
 * integration brief, checks and files. Undefined when the file has no readable `stages:` list; a field it cannot read is
 * left out (a check list with an unreadable item reads as no checks, so check positions are never misnumbered).
 */
export function planDetails(source: string): DownbeatProgressPlanDetail | undefined {
  const document = readBlockYaml(source)
  const stages = document.stages
  if (!Array.isArray(stages)) return undefined
  const details: DownbeatProgressPlanDetail = { stages: [] }
  for (const item of stages) {
    if (!isMapping(item) || typeof item.id !== 'string' || item.id === '') continue
    const brief = textOf(item.brief)
    details.stages.push({
      id: item.id,
      title: textOf(item.title) ?? item.id,
      ...(brief !== undefined ? { brief } : {}),
      acceptance: textListOf(item.acceptance),
      files: textListOf(item.files),
      checks: checksOf(item.checks),
    })
  }
  if (details.stages.length === 0) return undefined
  const integration = document.integration
  if (isMapping(integration)) {
    const brief = textOf(integration.brief)
    details.integration = {
      ...(brief !== undefined ? { brief } : {}),
      checks: checksOf(integration.checks),
      ...(Array.isArray(integration.files) ? { files: textListOf(integration.files) } : {}),
    }
  }
  return details
}

type YamlValue = string | YamlValue[] | YamlMapping
type YamlMapping = { [key: string]: YamlValue | undefined }

const isMapping = (value: YamlValue | undefined): value is YamlMapping => typeof value === 'object' && !Array.isArray(value)

const textOf = (value: YamlValue | undefined): string | undefined => typeof value === 'string' ? value : undefined

const textListOf = (value: YamlValue | undefined): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item !== '') : []

function checksOf(value: YamlValue | undefined): DownbeatProgressPlanCheck[] {
  if (!Array.isArray(value)) return []
  const checks: DownbeatProgressPlanCheck[] = []
  for (const item of value) {
    if (!isMapping(item) || typeof item.name !== 'string' || typeof item.command !== 'string') return []
    checks.push({ name: item.name, command: item.command, stageOnly: /^(?:true|True|TRUE)$/.test(textOf(item.stageOnly) ?? '') })
  }
  return checks
}

const KEY_LINE = /^([A-Za-z_][A-Za-z0-9_.-]*)[ \t]*:(?:[ \t]+(.*))?$/
const BLOCK_HEADER = /^([|>])([+-]?)[1-9]?[ \t]*(?:#.*)?$/

type Significant = { indent: number; text: string }

/**
 * Reads the block YAML subset plan files are written in: mappings, `- ` sequences (of scalars or mappings),
 * literal `|` and folded `>` scalars with chomping, plain, single- and double-quoted scalars over one or more
 * lines, single-line flow sequences and comments. Every scalar reads as a string. It never throws: a line it
 * cannot place is skipped with the lines nested under it, and a value it cannot read is left out.
 */
export function readBlockYaml(source: string): YamlMapping {
  const reader = new BlockReader(source.split(/\r?\n/))
  const first = reader.peek()
  if (!first) return {}
  return reader.mapping(first.indent)
}

class BlockReader {
  private index = 0
  private readonly lines: string[]
  constructor(lines: string[]) {
    this.lines = lines
  }

  peek(): Significant | undefined {
    while (this.index < this.lines.length) {
      const line = this.lines[this.index] ?? ''
      const text = line.trim()
      if (text !== '' && !text.startsWith('#')) return { indent: indentOf(line), text }
      this.index += 1
    }
    return undefined
  }

  mapping(indent: number, firstEntry?: string): YamlMapping {
    const mapping: YamlMapping = {}
    if (firstEntry !== undefined) this.entry(mapping, firstEntry, indent)
    for (let line = this.peek(); line && line.indent >= indent; line = this.peek()) {
      if (line.indent > indent || line.text.startsWith('- ') || line.text === '-') {
        this.index += 1
        this.skipDeeper(indent)
        continue
      }
      this.index += 1
      this.entry(mapping, line.text, indent)
    }
    return mapping
  }

  sequence(indent: number): YamlValue[] {
    const items: YamlValue[] = []
    for (let line = this.peek(); line && line.indent === indent && (line.text.startsWith('- ') || line.text === '-'); line = this.peek()) {
      this.index += 1
      const rest = line.text.slice(1).trimStart()
      const restIndent = indent + (line.text.length - rest.length)
      const value = KEY_LINE.test(rest) && !/^["']/.test(rest) ? this.mapping(restIndent, rest) : this.value(rest, indent)
      if (value !== undefined) items.push(value)
    }
    return items
  }

  private entry(mapping: YamlMapping, text: string, indent: number): void {
    const match = KEY_LINE.exec(text)
    if (!match) {
      this.skipDeeper(indent)
      return
    }
    const value = this.value(match[2] ?? '', indent)
    if (value !== undefined) mapping[match[1] ?? ''] = value
  }

  /** The value after a key or a dash at `indent`, reading any lines nested under it. */
  private value(rest: string, indent: number): YamlValue | undefined {
    const text = rest.trim()
    if (text === '' || text.startsWith('#')) {
      const next = this.peek()
      if (!next || next.indent < indent) return ''
      const isItem = next.text.startsWith('- ') || next.text === '-'
      if (isItem && next.indent >= indent) return this.sequence(next.indent)
      if (next.indent > indent) return this.mapping(next.indent)
      return ''
    }
    const header = BLOCK_HEADER.exec(text)
    if (header) return this.blockScalar(indent, header[1] === '>', header[2] ?? '')
    if (text.startsWith('"') || text.startsWith("'")) return this.quoted(text, indent)
    if (text.startsWith('[')) {
      const items = flowList(text)
      if (items === undefined) this.skipDeeper(indent)
      return items
    }
    if (text.startsWith('{') || text.startsWith('&') || text.startsWith('*') || text.startsWith('!')) {
      this.skipDeeper(indent)
      return undefined
    }
    return this.plain(text, indent)
  }

  private blockScalar(indent: number, isFolded: boolean, chomping: string): string {
    const body: string[] = []
    let contentIndent: number | undefined
    while (this.index < this.lines.length) {
      const line = this.lines[this.index] ?? ''
      if (line.trim() === '') {
        body.push('')
        this.index += 1
        continue
      }
      const lineIndent = indentOf(line)
      contentIndent ??= lineIndent
      if (lineIndent <= indent || lineIndent < contentIndent) break
      body.push(line.slice(contentIndent))
      this.index += 1
    }
    let trailing = 0
    while (body.length > 0 && body[body.length - 1] === '') {
      body.pop()
      trailing += 1
    }
    const content = isFolded ? fold(body) : body.join('\n')
    if (content === '' || chomping === '-') return content
    return chomping === '+' ? content + '\n'.repeat(trailing + 1) : `${content}\n`
  }

  private quoted(text: string, indent: number): string | undefined {
    const quote = text[0] ?? '"'
    const parts = [text.slice(1)]
    for (;;) {
      const joined = parts.join('\n')
      const end = closingQuote(joined, quote)
      if (end >= 0) {
        const after = joined.slice(end + 1).trim()
        if (after !== '' && !after.startsWith('#')) return undefined
        const folded = foldFlow(joined.slice(0, end).split('\n'))
        return quote === "'" ? folded.replace(/''/g, "'") : unescapeDouble(folded)
      }
      const line = this.lines[this.index]
      if (line === undefined || (line.trim() !== '' && indentOf(line) <= indent)) return undefined
      parts.push(line)
      this.index += 1
    }
  }

  private plain(text: string, indent: number): string {
    const lines = [stripComment(text)]
    while (this.index < this.lines.length) {
      const line = this.lines[this.index] ?? ''
      const trimmed = line.trim()
      if (trimmed !== '' && (indentOf(line) <= indent || trimmed.startsWith('#'))) break
      if (trimmed === '' && !this.isContinuedBelow(indent)) break
      lines.push(stripComment(trimmed))
      this.index += 1
    }
    return foldFlow(lines)
  }

  private isContinuedBelow(indent: number): boolean {
    for (let at = this.index; at < this.lines.length; at += 1) {
      const line = this.lines[at] ?? ''
      if (line.trim() !== '') return indentOf(line) > indent && !line.trim().startsWith('#')
    }
    return false
  }

  private skipDeeper(indent: number): void {
    for (let line = this.peek(); line && line.indent > indent; line = this.peek()) this.index += 1
  }
}

/** Folds a folded block scalar's lines: a single line break between plain lines reads as a space. */
function fold(lines: string[]): string {
  let text = ''
  let blanks = 0
  let previous: 'none' | 'plain' | 'indented' = 'none'
  for (const line of lines) {
    if (line === '') {
      blanks += 1
      continue
    }
    const kind = /^[ \t]/.test(line) ? 'indented' : 'plain'
    if (previous === 'none') text += '\n'.repeat(blanks)
    else if (previous === 'plain' && kind === 'plain') text += blanks > 0 ? '\n'.repeat(blanks) : ' '
    else text += '\n'.repeat(blanks + 1)
    text += line
    blanks = 0
    previous = kind
  }
  return text
}

/** Folds a multi-line plain or quoted scalar: lines are trimmed and joined by spaces, a blank line is a break. */
function foldFlow(lines: string[]): string {
  let text = ''
  let blanks = 0
  lines.forEach((raw, index) => {
    const line = index === 0 ? raw.trimEnd() : index === lines.length - 1 ? raw.trimStart() : raw.trim()
    if (index > 0 && line === '') {
      blanks += 1
      return
    }
    if (index > 0) text += blanks > 0 ? '\n'.repeat(blanks) : ' '
    text += line
    blanks = 0
  })
  return text
}

function closingQuote(text: string, quote: string): number {
  for (let at = 0; at < text.length; at += 1) {
    const character = text[at]
    if (quote === '"' && character === '\\') at += 1
    else if (character === quote) {
      if (quote === "'" && text[at + 1] === "'") at += 1
      else return at
    }
  }
  return -1
}

const ESCAPES: Record<string, string> = { '0': '\0', a: '\x07', b: '\b', t: '\t', '\t': '\t', n: '\n', v: '\v', f: '\f', r: '\r', e: '\x1b', ' ': ' ', '"': '"', '/': '/', '\\': '\\', N: '\x85', _: '\xa0' }

function unescapeDouble(text: string): string {
  return text.replace(/\\(x[0-9A-Fa-f]{2}|u[0-9A-Fa-f]{4}|U[0-9A-Fa-f]{8}|.)/g, (whole, code: string) => {
    if (code.length > 1) return String.fromCodePoint(Number.parseInt(code.slice(1), 16))
    return ESCAPES[code] ?? whole
  })
}

const stripComment = (text: string): string => text.replace(/[ \t]+#.*$/, '')
