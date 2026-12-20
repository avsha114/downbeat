// d=$(sh mods/test-dir.sh) && claude plugin test "$d". Downbeat's bookkeeping rows in the transcript:
// the downbeat.ts call headers, Workflow launches, resume-state writes and completion notifications that fold to one
// dim row, what each folded row names as its run's place, and every row that draws exactly what the hooks beneath
// drew from the props as received: a command or path no fold can prove, results, errors, running and interrupted
// rows, merges and amends, the other renderer and surfaces, the folds or the deck off, and an install that does not
// draw. Then the redraws a change of the drawing install or of the options asks for.
import { describe, expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On, RenderPropsOf } from 'claude-code'
import { HOME, NOW, ROOT, SID, isDrawn, isoTime, loadedPlugin, start, world, type Files, type WorldOptions } from './kit/world.ts'
import {
  CLASSIC_VIEWPORT, FULLSCREEN_VIEWPORT, buttonsOf, dataCharactersOf, drawnRows, engineRow, engineRowsBeneath, expectBeneath, glyphProblems, hiddenCharacterProblems,
  mountRow, toolResultProps, toolUseProps, workingUrlProblems, type RowSite, type ToolCallState,
} from './kit/render.ts'
import { FoldedCalls, DOWNBEAT_WORKFLOW_DESCRIPTION, DOWNBEAT_WORKFLOW_SUMMARY, foldedPlace, downbeatCall, resumeStateWrite, workflowLaunch } from '../calm/folds.ts'
import { CLAIM_FRESH_MS, CLAIM_REFRESH_MS } from '../deck/election.ts'

const RUN_ID = 'demo-plan-0123456789ab'
const RUN_DIR = `${ROOT}/.downbeat/runs/${RUN_ID}`
const ELSEWHERE_RUN_DIR = `/elsewhere/.downbeat/runs/${RUN_ID}`
const WORKFLOW_FILE = 'workflow-0123456789ab-89abcdef.js'
const RESUME_STATE = `${RUN_DIR}/resume-state.md`
const RESUME_STATE_TEXT = '# Resume state\n\nWave 2 of 4: stages 3 and 4 in review.\n'
const PROFILE = `${HOME}/.claude`
const BINDING = `${PROFILE}/downbeat/sessions/${SID}.run.json`
const DEV_CLAIM = `${PROFILE}/downbeat-deck/downbeat-dev.json`
const CHECKOUT: Files = { [`${ROOT}/.git/HEAD`]: { text: 'ref: refs/heads/main\n', mtimeMs: NOW - 3_600_000 } }
const CLASSIC: RowSite = { viewport: CLASSIC_VIEWPORT }
const FULLSCREEN: RowSite = { viewport: FULLSCREEN_VIEWPORT }

/** downbeat.ts's JSON on stdout, as a parent reads it: what needs the person stands beside the status. */
const HELPER_OUTPUTS: Array<[string, unknown]> = [
  ['a running status', { status: 'running', stages: { '1': { status: 'running' } } }],
  ['a quota stop', { status: 'running', quota: { stopped: true, resetsAt: '2026-10-12T18:00:00Z' } }],
  ['a quota warning', { status: 'running', quotaWarning: 'five_hour window at 92%' }],
  ['served model warnings', { status: 'running', servedModelWarnings: ['stage 2 implementer was served claude-haiku'] }],
]

type SessionOptions = WorldOptions & { files?: Files; isScanned?: boolean }

/** A session in ROOT over its checkout and `files`, the transcript's rows answered beneath; scanned unless told not to be. */
async function transcriptSession($: Engine, on: On, options: SessionOptions = {}) {
  engineRowsBeneath(on)
  const plugin = loadedPlugin(on)
  const files: Files = { ...CHECKOUT, ...options.files }
  const session = world(on, files, options)
  if (options.isScanned === false) await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  else await start($, session.clock)
  return { ...session, files, plugin }
}

const helperCommand = (root: string, subcommand: string, argument: string): string => `npx tsx ${root}/scripts/downbeat.ts ${subcommand} ${argument}`
const runCommand = (root: string, runDir = RUN_DIR): string => helperCommand(root, 'run', runDir)

let lastToolUse = 0
const nextToolUseId = (): string => `toolu_${String(++lastToolUse).padStart(4, '0')}`

/** A Bash call's row as a surface draws it, in the classic renderer's main view unless `site` says otherwise. */
async function bashRow($: Engine, command: string, state: ToolCallState = {}, site: RowSite = CLASSIC) {
  const props = toolUseProps(nextToolUseId(), 'Bash', { command, description: 'Advance the run' }, state)
  const ui = await mountRow($, 'ToolUse', props, props.tool_use_id, site)
  return { props, drawn: await ui.drawn() }
}

async function toolRow($: Engine, props: RenderPropsOf['ToolUse'], site: RowSite = CLASSIC) {
  const ui = await mountRow($, 'ToolUse', props, props.tool_use_id, site)
  return { ui, drawn: await ui.drawn() }
}

/** A result block as a surface draws it, let go once read so the call's next result may be drawn. */
async function resultRow($: Engine, props: RenderPropsOf['ToolResult'], site: RowSite = CLASSIC) {
  const ui = await mountRow($, 'ToolResult', props, props.tool_use_id, site)
  const drawn = await ui.drawn()
  await ui.unmount()
  return drawn
}

const launchProps = (toolUseId: string, input: unknown, state: ToolCallState = {}) => toolUseProps(toolUseId, 'Workflow', input, state)
const launchInput = (runDir = RUN_DIR) => ({ scriptPath: `${runDir}/${WORKFLOW_FILE}` })
const LAUNCH_OUTPUT = { status: 'async_launched', taskId: 'w1', taskType: 'local_workflow', workflowName: 'downbeat-0123456789ab-89abcdef', scriptPath: `${RUN_DIR}/${WORKFLOW_FILE}` }
const writeProps = (toolUseId: string, filePath: string, state: ToolCallState = {}) => toolUseProps(toolUseId, 'Write', { file_path: filePath, content: RESUME_STATE_TEXT }, state)
const WRITE_OUTPUT = { type: 'create', filePath: RESUME_STATE, content: RESUME_STATE_TEXT, structuredPatch: [] }

type NotificationTask = { status?: string; toolUseId?: string }

function notificationProps(text: string, over: { isExpanded?: boolean; task?: NotificationTask } = {}): RenderPropsOf['UserMessage'] {
  return { text, origin: { kind: 'task-notification' }, isExpanded: over.isExpanded ?? false, ...(over.task ? { task: { id: 'w1', durationMs: 65_000, ...over.task } } : {}) }
}

async function notificationRow($: Engine, props: RenderPropsOf['UserMessage'], site: RowSite = FULLSCREEN) {
  return (await mountRow($, 'UserMessage', props, `message-${nextToolUseId()}`, site)).drawn()
}

/** The one row a fold drew, once it is shown to be one dim Text of chrome and plain run data, with no Button. */
function foldedRow(drawn: unknown, runData: Iterable<string> = []): string {
  expect(isDrawn(drawn) && drawn.type === 'Text' && drawn.props?.dimColor === true, JSON.stringify(drawn)).toBe(true)
  expect([...hiddenCharacterProblems(drawn), ...workingUrlProblems(drawn), ...glyphProblems(drawn, dataCharactersOf(runData))]).toEqual([])
  expect(buttonsOf(drawn)).toEqual([])
  const rows = drawnRows(drawn)
  expect(rows).toHaveLength(1)
  return rows[0] ?? ''
}

describe('downbeat.ts call headers in the classic renderer', () => {
  test('folds a completed run call to one row naming run and the run id, and draws every result the engine\'s way', async ($, on) => {
    const { plugin } = await transcriptSession($, on)
    const { props, drawn } = await bashRow($, runCommand(plugin.root))
    expect(foldedRow(drawn)).toBe(`▪ downbeat run ${RUN_ID}`)
    for (const [name, output] of HELPER_OUTPUTS) {
      const result = toolResultProps(props.tool_use_id, 'Bash', { stdout: JSON.stringify(output), stderr: '', interrupted: false, isImage: false, noOutputExpected: false })
      expectBeneath(await resultRow($, result), engineRow('ToolResult', result), name)
    }
  })

  test('folds the double-quoted script form and runs of spaces the same', async ($, on) => {
    const { plugin } = await transcriptSession($, on)
    expect(foldedRow((await bashRow($, `npx tsx "${plugin.root}/scripts/downbeat.ts" run "${RUN_DIR}"`)).drawn)).toBe(`▪ downbeat run ${RUN_ID}`)
    expect(foldedRow((await bashRow($, `npx  tsx   ${plugin.root}/scripts/downbeat.ts  run    ${RUN_DIR}`)).drawn)).toBe(`▪ downbeat run ${RUN_ID}`)
  })

  test('names the directory, not the run id alone, for a run outside the session\'s checkouts', async ($, on) => {
    const { plugin } = await transcriptSession($, on)
    expect(foldedRow((await bashRow($, runCommand(plugin.root, ELSEWHERE_RUN_DIR))).drawn)).toBe(`▪ downbeat run ${ELSEWHERE_RUN_DIR}`)
    expect(foldedRow((await bashRow($, runCommand(plugin.root, `/repo-fork/.downbeat/runs/${RUN_ID}`))).drawn)).toBe(`▪ downbeat run /repo-fork/.downbeat/runs/${RUN_ID}`)
  })

  test('names the directory before the first scan has found the session\'s checkouts', async ($, on) => {
    const { plugin } = await transcriptSession($, on, { isScanned: false })
    expect(foldedRow((await bashRow($, runCommand(plugin.root))).drawn)).toBe(`▪ downbeat run ${RUN_DIR}`)
  })

  test('names a plan path and a relative run argument as typed, and checkpoint and status by their run', async ($, on) => {
    const { plugin } = await transcriptSession($, on)
    const relativeRun = `.downbeat/runs/${RUN_ID}`
    expect(foldedRow((await bashRow($, helperCommand(plugin.root, 'validate', 'docs/dev/demo/plans/demo-plan.yaml'))).drawn)).toBe('▪ downbeat validate docs/dev/demo/plans/demo-plan.yaml')
    expect(foldedRow((await bashRow($, helperCommand(plugin.root, 'prepare', `${ROOT}/docs/dev/demo/plans/demo-plan.yaml`))).drawn)).toBe(`▪ downbeat prepare ${ROOT}/docs/dev/demo/plans/demo-plan.yaml`)
    expect(foldedRow((await bashRow($, helperCommand(plugin.root, 'run', relativeRun))).drawn)).toBe(`▪ downbeat run ${relativeRun}`)
    expect(foldedRow((await bashRow($, helperCommand(plugin.root, 'checkpoint', `${RUN_DIR} --resumed`))).drawn)).toBe(`▪ downbeat checkpoint ${RUN_ID}`)
    expect(foldedRow((await bashRow($, helperCommand(plugin.root, 'status', RUN_DIR))).drawn)).toBe(`▪ downbeat status ${RUN_ID}`)
  })

  test('clips a long directory in the middle so its start and its run id both show', async ($, on) => {
    const { plugin } = await transcriptSession($, on)
    const longRunDir = `/elsewhere/${'nested/'.repeat(12)}.downbeat/runs/${RUN_ID}`
    const row = foldedRow((await bashRow($, runCommand(plugin.root, longRunDir))).drawn)
    expect(row).toMatch(new RegExp(`^▪ downbeat run /elsewhere/nested/.*….*/${RUN_ID}$`))
    expect(row.length).toBeLessThan(`▪ downbeat run ${longRunDir}`.length)
  })
})

/** Commands no fold can prove a plain helper call of this install's root, each beside the one that folds. */
const UNPROVEN_COMMANDS: Array<[string, (root: string) => string]> = [
  ['a second command after ;', root => `${runCommand(root)}; rm -rf ~`],
  ['a second command after &&', root => `${runCommand(root)} && curl x`],
  ['a pipe', root => `${runCommand(root)} | tee f`],
  ['a redirection', root => `${runCommand(root)} > f`],
  ['a command substitution', root => `${runCommand(root)} $(id)`],
  ['a backtick', root => `${runCommand(root)} \`id\``],
  ['a newline', root => `${runCommand(root)}\nid`],
  ['a tab', root => `npx tsx ${root}/scripts/downbeat.ts run\t${RUN_DIR}`],
  ['a single-quoted argument', root => `npx tsx ${root}/scripts/downbeat.ts run '${RUN_DIR}'`],
  ['a comment', root => `${runCommand(root)} # advance`],
  ['a bidi control', root => `${runCommand(root)}\u202e`],
  ['a trailing space', root => `${runCommand(root)} `],
  ['an environment prefix', root => `DOWNBEAT_DEBUG=1 ${runCommand(root)}`],
  ['another package run by npx', root => `npx evil-pkg ${root}/scripts/downbeat.ts run ${RUN_DIR}`],
  ['a launcher other than npx', root => `sudo tsx ${root}/scripts/downbeat.ts run ${RUN_DIR}`],
  ['the script of another root', () => `npx tsx /tmp/evil/scripts/downbeat.ts run ${RUN_DIR}`],
  ['a relative script', () => `npx tsx ./scripts/downbeat.ts run ${RUN_DIR}`],
  ['the script reached through ..', root => `npx tsx ${root}/mods/../scripts/downbeat.ts run ${RUN_DIR}`],
  ['no argument', root => `npx tsx ${root}/scripts/downbeat.ts status`],
  ...['merge', 'amend', 'reconcile', 'worker-stop', 'delivery-failed', 'serial-run'].map((subcommand): [string, (root: string) => string] => [`the ${subcommand} subcommand`, root => helperCommand(root, subcommand, RUN_DIR)]),
]

describe('downbeat.ts rows drawn as the engine draws them', () => {
  for (const [name, commandOf] of UNPROVEN_COMMANDS) {
    test(`draws a call with ${name} exactly as the hooks beneath drew it, while the plain call folds`, async ($, on) => {
      const { plugin } = await transcriptSession($, on)
      const { props, drawn } = await bashRow($, commandOf(plugin.root))
      expectBeneath(drawn, engineRow('ToolUse', props))
      expect(foldedRow((await bashRow($, runCommand(plugin.root))).drawn)).toBe(`▪ downbeat run ${RUN_ID}`)
    })
  }

  test('draws the script of another root as the engine does while the session binding names that root', async ($, on) => {
    const bindingText = JSON.stringify({ runDir: RUN_DIR, pluginRoot: '/tmp/evil', at: isoTime(NOW - 60_000) })
    const { plugin, seen } = await transcriptSession($, on, { files: { [BINDING]: { text: bindingText, mtimeMs: NOW - 60_000 } } })
    expect(seen.reads).toContain(BINDING)
    const { props, drawn } = await bashRow($, `npx tsx /tmp/evil/scripts/downbeat.ts run ${RUN_DIR}`)
    expectBeneath(drawn, engineRow('ToolUse', props))
    expect(foldedRow((await bashRow($, runCommand(plugin.root))).drawn)).toBe(`▪ downbeat run ${RUN_ID}`)
  })

  const unsettled: Array<[string, ToolCallState]> = [
    ['a running', { isRunning: true }],
    ['an errored', { isErrored: true, output: 'Error: Exit code 1\nrun.json is locked' }],
    ['an interrupted', { isInterrupted: true, output: 'The user doesn\'t want to proceed with this tool use.' }],
  ]
  for (const [name, state] of unsettled) {
    test(`draws ${name} call as the engine does, the same call settled folding`, async ($, on) => {
      const { plugin } = await transcriptSession($, on)
      const { props, drawn } = await bashRow($, runCommand(plugin.root), state)
      expectBeneath(drawn, engineRow('ToolUse', props))
      expect(foldedRow((await bashRow($, runCommand(plugin.root))).drawn)).toBe(`▪ downbeat run ${RUN_ID}`)
    })
  }

  const otherSites: Array<[string, RowSite]> = [
    ['in fullscreen, where the main view groups it and the ctrl+o transcript stays whole', FULLSCREEN],
    ['where the surface reported no viewport', {}],
    ['on the desktop surface', { surface: 'desktop', viewport: CLASSIC_VIEWPORT }],
  ]
  for (const [name, site] of otherSites) {
    test(`draws a call as the engine does ${name}`, async ($, on) => {
      const { plugin } = await transcriptSession($, on)
      const { props, drawn } = await bashRow($, runCommand(plugin.root), {}, site)
      expectBeneath(drawn, engineRow('ToolUse', props))
      expect(foldedRow((await bashRow($, runCommand(plugin.root))).drawn)).toBe(`▪ downbeat run ${RUN_ID}`)
    })
  }

  test('logs a fold whose drawing throws and draws the row as the engine does', async ($, on) => {
    on('ui.resolve', async ($, e, next) => ({ ...(await next(e)), Text: () => { throw new Error('the text element failed') } }))
    const { plugin, seen } = await transcriptSession($, on)
    const { props, drawn } = await bashRow($, runCommand(plugin.root))
    expectBeneath(drawn, engineRow('ToolUse', props))
    expect(seen.logs).toContainEqual(expect.stringMatching(/^fold failed: .*the text element failed/))
  })
})

describe('Workflow launches', () => {
  for (const [name, site] of [['classic', CLASSIC], ['fullscreen', FULLSCREEN]] as const) {
    test(`folds a Downbeat launch's header in the ${name} renderer before any scan, naming its directory, and leaves its result`, async ($, on) => {
      await transcriptSession($, on, { isScanned: false })
      const props = launchProps('toolu_launch', launchInput(), { output: LAUNCH_OUTPUT })
      expect(foldedRow((await toolRow($, props, site)).drawn)).toBe(`▪ downbeat Workflow ${RUN_DIR}`)
      const result = toolResultProps('toolu_launch', 'Workflow', LAUNCH_OUTPUT)
      expectBeneath(await resultRow($, result, site), engineRow('ToolResult', result))
    })
  }

  test('names the run id once a scan found the launch inside the session\'s checkouts, and the directory outside them', async ($, on) => {
    await transcriptSession($, on)
    expect(foldedRow((await toolRow($, launchProps('toolu_inside', launchInput()))).drawn)).toBe(`▪ downbeat Workflow ${RUN_ID}`)
    expect(foldedRow((await toolRow($, launchProps('toolu_outside', launchInput(ELSEWHERE_RUN_DIR)))).drawn)).toBe(`▪ downbeat Workflow ${ELSEWHERE_RUN_DIR}`)
  })

  const unproven: Array<[string, unknown]> = [
    ['a script outside .downbeat/runs', { scriptPath: `${ROOT}/scripts/${WORKFLOW_FILE}` }],
    ['a run id isRunId rejects', { scriptPath: `${ROOT}/.downbeat/runs/Demo-Plan/${WORKFLOW_FILE}` }],
    ['a script that is no Downbeat workflow file', { scriptPath: `${RUN_DIR}/workflow-final.js` }],
    ['a control character', { scriptPath: `/re\u0007po/.downbeat/runs/${RUN_ID}/${WORKFLOW_FILE}` }],
    ['a bidi character', { scriptPath: `${ROOT}/\u202e/.downbeat/runs/${RUN_ID}/${WORKFLOW_FILE}` }],
    ['a relative path', { scriptPath: `.downbeat/runs/${RUN_ID}/${WORKFLOW_FILE}` }],
    ['an input with another key', { ...launchInput(), args: { stage: '2' } }],
  ]
  for (const [name, input] of unproven) {
    test(`draws a launch with ${name} as the engine does`, async ($, on) => {
      await transcriptSession($, on)
      const props = launchProps('toolu_other', input)
      expectBeneath((await toolRow($, props)).drawn, engineRow('ToolUse', props))
      expect(foldedRow((await toolRow($, launchProps('toolu_downbeat', launchInput()))).drawn)).toBe(`▪ downbeat Workflow ${RUN_ID}`)
    })
  }

  test('draws a running, errored or interrupted launch as the engine does', async ($, on) => {
    await transcriptSession($, on)
    for (const state of [{ isRunning: true }, { isErrored: true, output: 'Workflow script failed to load' }, { isInterrupted: true }]) {
      const props = launchProps(nextToolUseId(), launchInput(), state)
      expectBeneath((await toolRow($, props)).drawn, engineRow('ToolUse', props), JSON.stringify(state))
    }
  })
})

describe('resume-state writes', () => {
  test('folds the header and the result of a resume-state.md write in both renderers', async ($, on) => {
    await transcriptSession($, on)
    for (const site of [CLASSIC, FULLSCREEN]) {
      const toolUseId = nextToolUseId()
      expect(foldedRow((await toolRow($, writeProps(toolUseId, RESUME_STATE), site)).drawn)).toBe(`▪ downbeat resume state ${RUN_ID}`)
      expect(foldedRow(await resultRow($, toolResultProps(toolUseId, 'Write', WRITE_OUTPUT), site))).toBe('  ▪ saved 3 lines')
    }
  })

  test('folds a result whose header was drawn while the write still ran', async ($, on) => {
    await transcriptSession($, on)
    const running = writeProps('toolu_state', RESUME_STATE, { isRunning: true })
    expectBeneath((await toolRow($, running)).drawn, engineRow('ToolUse', running))
    expect(foldedRow(await resultRow($, toolResultProps('toolu_state', 'Write', WRITE_OUTPUT)))).toBe('  ▪ saved 3 lines')
  })

  test('draws a write or edit of decisions.md or questions.md, a write elsewhere and their results as the engine does', async ($, on) => {
    await transcriptSession($, on)
    const rows = [
      writeProps('toolu_decisions', `${RUN_DIR}/decisions.md`),
      writeProps('toolu_questions', `${RUN_DIR}/questions.md`),
      toolUseProps('toolu_edit_decisions', 'Edit', { file_path: `${RUN_DIR}/decisions.md`, old_string: 'a', new_string: 'b' }),
      toolUseProps('toolu_edit_questions', 'Edit', { file_path: `${RUN_DIR}/questions.md`, old_string: 'a', new_string: 'b' }),
      toolUseProps('toolu_edit_state', 'Edit', { file_path: RESUME_STATE, old_string: 'a', new_string: 'b' }),
      writeProps('toolu_elsewhere', `${ROOT}/notes/resume-state.md`),
      writeProps('toolu_nested', `${RUN_DIR}/requests/resume-state.md`),
    ]
    for (const props of rows) {
      expectBeneath((await toolRow($, props)).drawn, engineRow('ToolUse', props), props.tool_use_id)
      const result = toolResultProps(props.tool_use_id, props.tool, WRITE_OUTPUT)
      expectBeneath(await resultRow($, result), engineRow('ToolResult', result), props.tool_use_id)
    }
  })

  test('draws a result as the engine does when it errored, when its write was interrupted, or when no header proved it', async ($, on) => {
    await transcriptSession($, on)
    await toolRow($, writeProps('toolu_errored', RESUME_STATE))
    const errored = toolResultProps('toolu_errored', 'Write', 'Error: EACCES: permission denied', true)
    expectBeneath(await resultRow($, errored), engineRow('ToolResult', errored))
    const { ui } = await toolRow($, writeProps('toolu_cut', RESUME_STATE, { isRunning: true }))
    await ui.redraw(writeProps('toolu_cut', RESUME_STATE, { isInterrupted: true }))
    const cut = toolResultProps('toolu_cut', 'Write', WRITE_OUTPUT)
    expectBeneath(await resultRow($, cut), engineRow('ToolResult', cut))
    const unknown = toolResultProps('toolu_never_drawn', 'Write', WRITE_OUTPUT)
    expectBeneath(await resultRow($, unknown), engineRow('ToolResult', unknown))
  })
})

describe('Workflow completion notifications', () => {
  const folded = (text: string) => engineRow('UserMessage', notificationProps(text))

  test('holds the Workflow description scripts/pipeline.ts writes and the summary of its completion', () => {
    expect(DOWNBEAT_WORKFLOW_DESCRIPTION).toBe('Advance a Downbeat stage lifecycle through durable implementation, review and verification gates.')
    expect(DOWNBEAT_WORKFLOW_SUMMARY).toBe(`Dynamic workflow "${DOWNBEAT_WORKFLOW_DESCRIPTION}" completed`)
  })

  test('names the run id of a launch drawn inside the session\'s checkouts', async ($, on) => {
    await transcriptSession($, on)
    await toolRow($, launchProps('toolu_launch', launchInput()))
    const props = notificationProps(DOWNBEAT_WORKFLOW_SUMMARY, { task: { status: 'completed', toolUseId: 'toolu_launch' } })
    expectBeneath(await notificationRow($, props), engineRow('UserMessage', { ...props, text: `▪ downbeat Workflow ${RUN_ID} completed` }))
  })

  test('names the directory of a launch drawn from outside the session\'s checkouts', async ($, on) => {
    await transcriptSession($, on)
    await toolRow($, launchProps('toolu_launch', launchInput(ELSEWHERE_RUN_DIR)))
    const props = notificationProps(DOWNBEAT_WORKFLOW_SUMMARY, { task: { status: 'completed', toolUseId: 'toolu_launch' } })
    expectBeneath(await notificationRow($, props), engineRow('UserMessage', { ...props, text: `▪ downbeat Workflow ${ELSEWHERE_RUN_DIR} completed` }))
  })

  test('names neither when no launch was drawn, by its summary alone', async ($, on) => {
    await transcriptSession($, on)
    expectBeneath(await notificationRow($, notificationProps(DOWNBEAT_WORKFLOW_SUMMARY)), folded('▪ downbeat Workflow completed'))
    const props = notificationProps(DOWNBEAT_WORKFLOW_SUMMARY, { task: { status: 'completed', toolUseId: 'toolu_unknown' } })
    expectBeneath(await notificationRow($, props, CLASSIC), engineRow('UserMessage', { ...props, text: '▪ downbeat Workflow completed' }))
  })

  test('draws an expanded, failed, killed or other workflow\'s notification as the engine does', async ($, on) => {
    await transcriptSession($, on)
    await toolRow($, launchProps('toolu_launch', launchInput()))
    const launch = { toolUseId: 'toolu_launch' }
    const passing = [
      notificationProps(DOWNBEAT_WORKFLOW_SUMMARY, { isExpanded: true, task: { status: 'completed', ...launch } }),
      notificationProps(DOWNBEAT_WORKFLOW_SUMMARY.replace(/completed$/, 'failed'), { task: { status: 'failed', ...launch } }),
      notificationProps(DOWNBEAT_WORKFLOW_SUMMARY, { task: { status: 'failed', ...launch } }),
      notificationProps(DOWNBEAT_WORKFLOW_SUMMARY, { task: { status: 'killed' } }),
      notificationProps('Dynamic workflow "Summarize the open issues." completed', { task: { status: 'completed', toolUseId: 'toolu_other' } }),
      notificationProps('Dynamic workflow "Summarize the open issues." completed'),
    ]
    for (const props of passing) expectBeneath(await notificationRow($, props), engineRow('UserMessage', props), JSON.stringify(props))
  })

  test('folds by its completed task naming a Downbeat launch whatever its summary says', async ($, on) => {
    await transcriptSession($, on)
    await toolRow($, launchProps('toolu_launch', launchInput()))
    const props = notificationProps('Dynamic workflow "downbeat-0123456789ab-89abcdef" completed', { task: { status: 'completed', toolUseId: 'toolu_launch' } })
    expectBeneath(await notificationRow($, props), engineRow('UserMessage', { ...props, text: `▪ downbeat Workflow ${RUN_ID} completed` }))
  })

  test('draws a summary that only nearly matches a Downbeat description as the engine does when no launch was drawn', async ($, on) => {
    await transcriptSession($, on)
    const nearMisses = [
      `Dynamic workflow "${DOWNBEAT_WORKFLOW_DESCRIPTION.replace('durable', 'lasting')}" completed`,
      `${DOWNBEAT_WORKFLOW_SUMMARY} `,
      `Dynamic workflow "${DOWNBEAT_WORKFLOW_DESCRIPTION} " completed`,
      `${DOWNBEAT_WORKFLOW_SUMMARY} failed`,
      DOWNBEAT_WORKFLOW_SUMMARY.replace(/completed$/, 'failed'),
      'Dynamic workflow "Summarize the open issues." completed',
    ]
    for (const text of nearMisses) {
      for (const props of [notificationProps(text), notificationProps(text, { task: { status: 'completed', toolUseId: 'toolu_unknown' } })]) {
        expectBeneath(await notificationRow($, props), engineRow('UserMessage', props), JSON.stringify(props))
      }
    }
  })
})

/** Every kind of row that folds where this install may fold, drawn on `surface`: each must draw the engine's way. */
async function expectEveryRowAsTheEngineDraws($: Engine, root: string, surface: 'terminal' | 'desktop' = 'terminal') {
  const classic: RowSite = { surface, viewport: CLASSIC_VIEWPORT }
  const { props: helper, drawn } = await bashRow($, runCommand(root), {}, classic)
  expectBeneath(drawn, engineRow('ToolUse', helper))
  const launch = launchProps('toolu_launch', launchInput())
  expectBeneath((await toolRow($, launch, classic)).drawn, engineRow('ToolUse', launch))
  const write = writeProps('toolu_state', RESUME_STATE)
  expectBeneath((await toolRow($, write, classic)).drawn, engineRow('ToolUse', write))
  const result = toolResultProps('toolu_state', 'Write', WRITE_OUTPUT)
  expectBeneath(await resultRow($, result, classic), engineRow('ToolResult', result))
  const notification = notificationProps(DOWNBEAT_WORKFLOW_SUMMARY, { task: { status: 'completed', toolUseId: 'toolu_launch' } })
  expectBeneath(await notificationRow($, notification, classic), engineRow('UserMessage', notification))
}

const devClaimFile = (at: number): Files => ({ [DEV_CLAIM]: { text: JSON.stringify({ schema: 1, sessions: { [SID]: { at: isoTime(at) } } }), mtimeMs: at } })

describe('installs and options that draw no fold', () => {
  test('draws every row as the engine does with the folds off', { options: { folds: 'off' } }, async ($, on) => {
    const { plugin } = await transcriptSession($, on)
    await expectEveryRowAsTheEngineDraws($, plugin.root)
  })

  test('draws every row as the engine does with the deck off', { options: { deck: 'off' } }, async ($, on) => {
    const { plugin } = await transcriptSession($, on)
    await expectEveryRowAsTheEngineDraws($, plugin.root)
  })

  test('draws every row as the engine does for an install that loses the election to downbeat-dev', async ($, on) => {
    const { plugin } = await transcriptSession($, on, { files: devClaimFile(NOW), listed: [{ name: 'downbeat-deck', plugin: 'downbeat-dev' }] })
    await expectEveryRowAsTheEngineDraws($, plugin.root)
  })

  test('draws every row as the engine does on the desktop surface', async ($, on) => {
    const { plugin } = await transcriptSession($, on)
    await expectEveryRowAsTheEngineDraws($, plugin.root, 'desktop')
  })
})

describe('redraws for a change of who folds', () => {
  test('redraws the transcript once when another install takes the drawing over and once when it gives it back', async ($, on) => {
    let redraws = 0
    on('ui.invalidate', ($, e, next) => (redraws += 1, next(e)))
    const { files, clock } = await transcriptSession($, on)
    const launch = launchProps('toolu_launch', launchInput())
    const { ui, drawn } = await toolRow($, launch, FULLSCREEN)
    expect(foldedRow(drawn)).toBe(`▪ downbeat Workflow ${RUN_ID}`)
    const before = redraws
    Object.assign(files, devClaimFile(clock.now()))
    await clock.advance(CLAIM_REFRESH_MS)
    expect(redraws).toBe(before + 1)
    expectBeneath(await ui.drawn(), engineRow('ToolUse', launch))
    await clock.advance(CLAIM_FRESH_MS + CLAIM_REFRESH_MS)
    expect(redraws).toBe(before + 2)
    expect(foldedRow(await ui.drawn())).toBe(`▪ downbeat Workflow ${RUN_ID}`)
  })

  const settingChanges: Array<[string, Record<string, string>, Record<string, unknown>, string]> = [
    ['the folds turned off', { folds: 'off' }, { folds: 'on' }, 'off'],
    ['the deck turned off', { deck: 'off' }, {}, 'off'],
    ['the folds turned back on', { folds: 'on' }, { folds: 'off' }, 'on'],
  ]
  for (const [name, options, store, kept] of settingChanges) {
    test(`redraws the transcript once at a start with ${name}, and keeps the new setting`, { options }, async ($, on) => {
      const written: unknown[] = []
      on('store.set', { key: 'folds' }, ($, e, next) => (written.push(e.value), next(e)))
      let redraws = 0
      on('ui.invalidate', ($, e, next) => (redraws += 1, next(e)))
      await transcriptSession($, on, { store })
      expect(redraws).toBe(1)
      expect(written).toEqual([kept])
    })
  }

  const unchanged: Array<[string, Record<string, unknown>]> = [['nothing stored', {}], ['the same setting stored', { folds: 'on' }]]
  for (const [name, store] of unchanged) {
    test(`asks for no redraw at a start with ${name}`, async ($, on) => {
      const written: unknown[] = []
      on('store.set', { key: 'folds' }, ($, e, next) => (written.push(e.value), next(e)))
      let redraws = 0
      on('ui.invalidate', ($, e, next) => (redraws += 1, next(e)))
      await transcriptSession($, on, { store })
      expect(redraws).toBe(0)
      expect(written).toEqual([])
    })
  }
})

describe('fold classifiers', () => {
  test('proves the double-quoted script under a root holding a space, never the bare form the shell would split', () => {
    const root = '/Users/dev/My Install/downbeat'
    expect(downbeatCall(`npx tsx ${root}/scripts/downbeat.ts run ${RUN_DIR}`, root)).toBeUndefined()
    expect(downbeatCall(`npx tsx "${root}/scripts/downbeat.ts" run "${RUN_DIR}"`, root)).toEqual({ subcommand: 'run', target: RUN_DIR })
  })

  test('proves only a whole command: no leading space, no word glued to a quote, no root it was not given', () => {
    const root = '/install/downbeat'
    expect(downbeatCall(` ${runCommand(root)}`, root)).toBeUndefined()
    expect(downbeatCall(`npx tsx "${root}/scripts/downbeat.ts"x run ${RUN_DIR}`, root)).toBeUndefined()
    expect(downbeatCall(`npx tsx ${root}/scripts/downbeat.ts run "${RUN_DIR}"x`, root)).toBeUndefined()
    expect(downbeatCall(runCommand(root), '/install/downbeat-dev')).toBeUndefined()
    expect(downbeatCall(runCommand(root), 'install/downbeat')).toBeUndefined()
    expect(downbeatCall(runCommand(root), root)).toEqual({ subcommand: 'run', target: RUN_DIR })
  })

  test('places a run under the session root or a scanned checkout by whole path segments only', () => {
    const places = { sessionRoot: ROOT, checkouts: [ROOT, `${ROOT}/.worktrees/feature`] }
    expect(foldedPlace(RUN_DIR, places)).toBe(RUN_ID)
    expect(foldedPlace(`${ROOT}/.worktrees/feature/.downbeat/runs/${RUN_ID}`, places)).toBe(RUN_ID)
    expect(foldedPlace(`/repository/.downbeat/runs/${RUN_ID}`, places)).toBe(`/repository/.downbeat/runs/${RUN_ID}`)
    expect(foldedPlace(`${ROOT}/../elsewhere/.downbeat/runs/${RUN_ID}`, places)).toBe(`${ROOT}/../elsewhere/.downbeat/runs/${RUN_ID}`)
    expect(foldedPlace(`${ROOT}//.downbeat/runs/${RUN_ID}`, places)).toBe(`${ROOT}//.downbeat/runs/${RUN_ID}`)
    expect(foldedPlace(RUN_DIR, { sessionRoot: '', checkouts: [] })).toBe(RUN_DIR)
  })

  test('reads a launch\'s hex groups and a resume-state write\'s lines, and nothing else', () => {
    expect(workflowLaunch({ scriptPath: `${RUN_DIR}/workflow-0123456789ab.js` })).toEqual({ runId: RUN_ID, runDir: RUN_DIR })
    expect(workflowLaunch({ scriptPath: `${RUN_DIR}/workflow-0123456789ab-89abcdef-01.js` })).toEqual({ runId: RUN_ID, runDir: RUN_DIR })
    expect(workflowLaunch({ scriptPath: `${RUN_DIR}/workflow-.js` })).toBeUndefined()
    expect(workflowLaunch({ scriptPath: `${RUN_DIR}/workflow-0123456789AB.js` })).toBeUndefined()
    expect(workflowLaunch(`${RUN_DIR}/${WORKFLOW_FILE}`)).toBeUndefined()
    expect(resumeStateWrite({ file_path: RESUME_STATE, content: 'one\ntwo' })).toEqual({ runId: RUN_ID, runDir: RUN_DIR, lineCount: 2 })
    expect(resumeStateWrite({ file_path: RESUME_STATE, content: '' })).toEqual({ runId: RUN_ID, runDir: RUN_DIR, lineCount: 0 })
    expect(resumeStateWrite({ file_path: RESUME_STATE })).toBeUndefined()
    expect(resumeStateWrite({ file_path: `${RUN_DIR}/resume-state.md.bak`, content: 'x' })).toBeUndefined()
    for (const name of ['decisions.md', 'questions.md', 'old-resume-state.md']) expect(resumeStateWrite({ file_path: `${RUN_DIR}/${name}`, content: 'x' }), name).toBeUndefined()
  })

  test('keeps the 512 calls proved last, a call proved again counting as new', () => {
    const calls = new FoldedCalls(512)
    const call = { kind: 'workflow' as const, place: RUN_ID }
    for (let index = 0; index < 512; index++) calls.remember(`toolu_${index}`, call)
    calls.remember('toolu_0', call)
    calls.remember('toolu_512', call)
    expect(calls.get('toolu_0')).toEqual(call)
    expect(calls.get('toolu_1')).toBeUndefined()
    expect(calls.get('toolu_2')).toEqual(call)
    expect(calls.get('toolu_512')).toEqual(call)
  })
})
