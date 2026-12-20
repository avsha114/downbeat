import { describe, it, expect } from 'vitest'
import { buildPhases, dependencyOrder, readyStages } from './topology.js'

type Stage = { id: string; dependsOn: string[]; files: string[] }
const stage = (id: string, dependsOn: string[] = [], files: string[] = []): Stage => ({ id, dependsOn, files })

describe('buildPhases — boundary table: degenerate (0 stages)', () => {
  it('empty input -> empty phases and no demotions', () => {
    expect(buildPhases([])).toEqual({ phases: [], demotions: [] })
  })
})

describe('buildPhases — phase index k: deps exactly in phases < k', () => {
  it('no-deps stages all land in phase 0, in input order (determinism)', () => {
    const stages = [stage('c'), stage('a'), stage('b')]
    const { phases, demotions } = buildPhases(stages)
    expect(phases).toEqual([['c', 'a', 'b']])
    expect(demotions).toEqual([])
  })

  it('linear chain: each stage in its own phase, one level per dependency hop', () => {
    const stages = [stage('a'), stage('b', ['a']), stage('c', ['b'])]
    expect(buildPhases(stages).phases).toEqual([['a'], ['b'], ['c']])
  })

  it('diamond: b and c (both depending only on a) share phase 1, in input order; d needs both', () => {
    const stages = [stage('a'), stage('b', ['a']), stage('c', ['a']), stage('d', ['b', 'c'])]
    const { phases } = buildPhases(stages)
    expect(phases[0]).toEqual(['a'])
    expect(phases[1]).toEqual(['b', 'c'])
    expect(phases[2]).toEqual(['d'])
  })

  it('a stage listed before its dependency still lands in the later phase', () => {
    const stages = [stage('child', ['parent']), stage('parent')]
    expect(buildPhases(stages).phases).toEqual([['parent'], ['child']])
  })
})

describe('buildPhases — boundary table: dependency graph errors', () => {
  it('a dependency on an unknown stage id throws, naming both the stage and the missing dependency', () => {
    const stages = [stage('alpha', ['ghost'])]
    expect(() => buildPhases(stages)).toThrow(/"alpha"/)
    expect(() => buildPhases(stages)).toThrow(/"ghost"/)
  })

  it('a cycle throws, naming the stages involved', () => {
    const stages = [stage('ping', ['pong']), stage('pong', ['ping'])]
    let err: unknown
    try { buildPhases(stages) } catch (e) { err = e }
    expect(err).toBeInstanceOf(Error)
    const msg = (err as Error).message
    expect(msg).toMatch(/cycle/i)
    expect(msg).toMatch(/ping/)
    expect(msg).toMatch(/pong/)
  })

  it('a longer cycle throws, naming every stage on the cycle', () => {
    const stages = [stage('red', ['blue']), stage('green', ['red']), stage('blue', ['green'])]
    let err: unknown
    try { buildPhases(stages) } catch (e) { err = e }
    expect(err).toBeInstanceOf(Error)
    const msg = (err as Error).message
    expect(msg).toMatch(/cycle/i)
    expect(msg).toMatch(/red/)
    expect(msg).toMatch(/green/)
    expect(msg).toMatch(/blue/)
  })

  it('a stage depending on itself throws as a one-stage cycle', () => {
    const stages = [stage('loop', ['loop'])]
    expect(() => buildPhases(stages)).toThrow(/cycle/i)
    expect(() => buildPhases(stages)).toThrow(/loop -> loop/)
  })
})

describe('buildPhases — boundary table: same-phase file-overlap demotion', () => {
  it('two independent stages sharing a file demote into consecutive sub-phases, and the demotion is logged', () => {
    const stages = [stage('a', [], ['shared.ts']), stage('b', [], ['shared.ts'])]
    const { phases, demotions } = buildPhases(stages)
    expect(phases).toEqual([['a'], ['b']])
    expect(demotions).toHaveLength(1)
    expect(demotions[0].stage).toBe('b')
    expect(demotions[0].reason).toMatch(/shared\.ts/)
    expect(demotions[0].reason).toMatch(/"a"/)
  })

  it('n sharers (n=3) chain into n consecutive singleton sub-phases, every demotion logged', () => {
    const stages = [stage('a', [], ['x.ts']), stage('b', [], ['x.ts']), stage('c', [], ['x.ts'])]
    const { phases, demotions } = buildPhases(stages)
    expect(phases).toEqual([['a'], ['b'], ['c']])
    expect(demotions.map((d) => d.stage)).toEqual(['b', 'c'])
  })

  it('a demoted stage joins the first existing sub-phase it does not conflict with, and the demotion is still logged', () => {
    const stages = [stage('a', [], ['f1.ts', 'f2.ts']), stage('b', [], ['f1.ts']), stage('c', [], ['f2.ts'])]
    const { phases, demotions } = buildPhases(stages)
    expect(phases).toEqual([['a'], ['b', 'c']])
    expect(demotions.map((d) => d.stage)).toEqual(['b', 'c'])
    expect(demotions[1].reason).toMatch(/f2\.ts/)
    expect(demotions[1].reason).toMatch(/"a"/)
  })

  it('demotion applies inside a later phase too, not only phase 0', () => {
    const stages = [stage('a'), stage('b', ['a'], ['f.ts']), stage('c', ['a'], ['f.ts'])]
    const { phases, demotions } = buildPhases(stages)
    expect(phases).toEqual([['a'], ['b'], ['c']])
    expect(demotions.map((d) => d.stage)).toEqual(['c'])
  })

  it('two stages with EMPTY files[] never demote against each other, even though [] "overlaps" [] under a naive check', () => {
    const stages = [stage('a', [], []), stage('b', [], [])]
    const { phases, demotions } = buildPhases(stages)
    expect(phases).toEqual([['a', 'b']])
    expect(demotions).toEqual([])
  })

  it('stages sharing a file across DIFFERENT phases (dependency already separates them) needs no demotion', () => {
    const stages = [stage('a', [], ['shared.ts']), stage('b', ['a'], ['shared.ts'])]
    const { phases, demotions } = buildPhases(stages)
    expect(phases).toEqual([['a'], ['b']])
    expect(demotions).toEqual([])
  })

  it('an unrelated stage with disjoint files is not dragged into the sharers\' demotion chain', () => {
    const stages = [stage('a', [], ['shared.ts']), stage('b', [], ['shared.ts']), stage('solo', [], ['solo-only.ts'])]
    const { phases } = buildPhases(stages)
    expect(phases).toEqual([['a', 'solo'], ['b']])
    expect(phases.some((p) => p.includes('b') && p.includes('solo'))).toBe(false)
  })
})

describe('readyStages', () => {
  const stages = [stage('a', [], ['a.ts']), stage('b', ['a'], ['b.ts']), stage('c', [], ['c.ts'])]

  it('starts every stage whose own dependencies merged and says why each other pending stage waits', () => {
    expect(readyStages(stages, {}, 2)).toEqual({ start: ['a', 'c'], waiting: [{ stage: 'b', reason: 'waits for dependency "a" (pending) to merge' }] })
  })

  it('starts a dependent as soon as its dependency merged, whatever an independent stage is doing', () => {
    expect(readyStages(stages, { a: 'merged', c: 'running' }, 1)).toEqual({ start: ['b'], waiting: [] })
  })

  it('does not start a dependent of a passed stage that has not merged', () => {
    expect(readyStages(stages, { a: 'passed', c: 'running' }, 1).waiting).toEqual([{ stage: 'b', reason: 'waits for dependency "a" (passed) to merge' }])
  })

  it('names a blocked dependency and keeps starting the stages that do not depend on it', () => {
    expect(readyStages(stages, { a: 'blocked' }, 2)).toEqual({ start: ['c'], waiting: [{ stage: 'b', reason: 'dependency "a" is blocked' }] })
  })

  it('starts no more stages than the free slots and none with no slot', () => {
    expect(readyStages(stages, {}, 1)).toEqual({ start: ['a'], waiting: [{ stage: 'b', reason: 'waits for dependency "a" (pending) to merge' }, { stage: 'c', reason: 'waits for a free lifecycle slot' }] })
    expect(readyStages(stages, {}, 0).start).toEqual([])
  })

  it('never lists a running, passed, merged or blocked stage as started or waiting', () => {
    const progress = { a: 'merged', b: 'running', c: 'blocked' } as const
    expect(readyStages(stages, progress, 2)).toEqual({ start: [], waiting: [] })
  })

  it('holds a stage that shares a file with a running or passed-but-unmerged stage, and with a stage it starts beside', () => {
    const sharing = [stage('x', [], ['shared.ts']), stage('y', [], ['shared.ts', 'y.ts']), stage('z', [], ['z.ts'])]
    expect(readyStages(sharing, { x: 'running' }, 2)).toEqual({ start: ['z'], waiting: [{ stage: 'y', reason: 'shares "shared.ts" with stage "x", which has not merged' }] })
    expect(readyStages(sharing, { x: 'passed' }, 2).waiting).toEqual([{ stage: 'y', reason: 'shares "shared.ts" with stage "x", which has not merged' }])
    expect(readyStages(sharing, { x: 'merged' }, 2).start).toEqual(['y', 'z'])
    expect(readyStages(sharing, {}, 3)).toEqual({ start: ['x', 'z'], waiting: [{ stage: 'y', reason: 'shares "shared.ts" with stage "x", which has not merged' }] })
  })

  it('treats a stage with no known files as sharing none', () => {
    expect(readyStages([stage('p', [], []), stage('q', [], [])], { p: 'running' }, 1).start).toEqual(['q'])
  })

  it('starts the stage heading the longest chain of dependents first and lists the waiting stages in plan order', () => {
    const chained = [stage('short'), stage('head'), stage('middle', ['head']), stage('tail', ['middle']), stage('other')]
    expect(readyStages(chained, {}, 1)).toEqual({ start: ['head'], waiting: [
      { stage: 'short', reason: 'waits for a free lifecycle slot' },
      { stage: 'middle', reason: 'waits for dependency "head" (pending) to merge' },
      { stage: 'tail', reason: 'waits for dependency "middle" (pending) to merge' },
      { stage: 'other', reason: 'waits for a free lifecycle slot' },
    ] })
    expect(readyStages(chained, {}, 2).start).toEqual(['head', 'short'])
    expect(readyStages(chained, { head: 'merged', short: 'running' }, 1).start).toEqual(['middle'])
  })

  it('starts stages with equal chains in plan order', () => {
    const chained = [stage('short'), stage('head'), stage('middle', ['head']), stage('tail', ['middle']), stage('other')]
    expect(readyStages(chained, { head: 'merged', middle: 'merged' }, 2).start).toEqual(['short', 'tail'])
  })

  it('measures a chain by its longest path, not by how many stages depend on its head', () => {
    const branching = [stage('wide'), stage('w1', ['wide']), stage('w2', ['wide']), stage('w3', ['wide']), stage('deep'), stage('d1', ['deep']), stage('d2', ['d1'])]
    expect(readyStages(branching, {}, 1).start).toEqual(['deep'])
  })

  it('counts a chain through a stage that joins two dependencies', () => {
    const joining = [stage('solo'), stage('left'), stage('right'), stage('join', ['left', 'right']), stage('end', ['join'])]
    expect(readyStages(joining, {}, 2).start).toEqual(['left', 'right'])
    expect(readyStages(joining, { left: 'merged' }, 1).start).toEqual(['right'])
  })

  it('counts no dependent held behind a blocked stage, directly or through other stages, unless that stage is being retried', () => {
    const held = [stage('blocker'), stage('live'), stage('l1', ['live']), stage('l2', ['l1']), stage('feeder'), stage('join', ['feeder', 'blocker']), stage('j1', ['join']), stage('j2', ['j1'])]
    expect(readyStages(held, { blocker: 'blocked' }, 1).start).toEqual(['live'])
    expect(readyStages(held, { blocker: 'running' }, 1).start).toEqual(['feeder'])
    expect(readyStages(held, { blocker: 'blocked' }, 1, new Set(['blocker'])).start).toEqual(['feeder'])
    const throughAnother = [stage('blocker'), stage('gate', ['blocker']), stage('live'), stage('l1', ['live']), stage('feeder'), stage('join', ['feeder', 'gate']), stage('j1', ['join']), stage('j2', ['j1'])]
    expect(readyStages(throughAnother, { blocker: 'blocked' }, 1).start).toEqual(['live'])
  })

  it('gives a shared file to the stage with the longer chain', () => {
    const sharing = [stage('first', [], ['shared.ts']), stage('second', [], ['shared.ts']), stage('after', ['second'])]
    expect(readyStages(sharing, {}, 2)).toEqual({ start: ['second'], waiting: [
      { stage: 'first', reason: 'shares "shared.ts" with stage "second", which has not merged' },
      { stage: 'after', reason: 'waits for dependency "second" (pending) to merge' },
    ] })
  })

  it('still chooses when a dependency is unknown or the dependencies form a cycle', () => {
    expect(readyStages([stage('a', ['ghost']), stage('b')], {}, 2)).toEqual({ start: ['b'], waiting: [{ stage: 'a', reason: 'waits for dependency "ghost" (pending) to merge' }] })
    expect(readyStages([stage('x', ['y']), stage('y', ['x']), stage('z')], {}, 1).start).toEqual(['z'])
  })
})

describe('dependencyOrder', () => {
  it('lists every stage after all of its dependencies, a stage listed before its dependency included', () => {
    expect(dependencyOrder([stage('child', ['parent']), stage('parent'), stage('free')])).toEqual(['parent', 'free', 'child'])
  })
})
