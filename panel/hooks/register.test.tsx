import { expect, mock, test } from 'claude-code/testing'

const PANE = {
  plugin: 'agent-loop-panel',
  component: 'Pane',
  requestId: 'agent-loop',
  props: {
    title: 'agent-loop',
    isFocused: false,
    bodyColumns: 160,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 40 },
    view: {},
  },
} as const

const BAND = (maxRows: number) => ({
  plugin: 'agent-loop-panel',
  component: 'AbovePrompt',
  props: { hasSurvey: false, isWorking: false, maxRows, bodyColumns: 160, scroll: { offset: 0, bodyRows: maxRows }, view: {} },
}) as const

const STATE = '/repo/.git/agent-loop'
const RUN = `${STATE}/runs/20261027-113232`
const at = (hms: string) => Date.parse(`2026-10-27T${hms}`)
const START = at('11:40:00')

// A run mid-build: #824 has two reviewers running, #825 is ready, #826 was deferred and #827
// waits for #824. Each test starts from this and changes what it needs.
type Fixture = {
  now: number
  tickets: Record<string, object>
  finished: string | null
  files: Record<string, number> // run folder file -> mtime
  log: string[]
  beatAgeMs: number | null // how old heartbeat.json is; null: none
  pidAlive: boolean
  contents: Record<string, string> // result files the panel reads
}

function fixture(): Fixture {
  return {
    now: START,
    finished: null,
    tickets: {
      '824': { ref: '#824', name: 'Show runs without reading their payload', stage: 'review-spec', rounds: 1, risk: 'high' },
      '825': { ref: '#825', name: 'Filter runs', stage: 'done', status: 'ready' },
      '826': { ref: '#826', name: 'Export runs', stage: 'done', status: 'deferred', why: 'overlaps #824 on runs.ts' },
      '827': { ref: '#827', name: 'Archive runs', stage: 'waiting', why: 'waits for #824' },
    },
    files: {
      '824.plan.prompt.md': at('11:32:32'),
      '824.plan.json': at('11:33:40'),
      '824.implement.prompt.md': at('11:33:41'),
      '824.implement.json': at('11:38:00'),
      '824.review-spec.prompt.md': at('11:39:58'),
      '824.review-correctness.prompt.md': at('11:39:58'),
      '824.review-standards.prompt.md': at('11:39:58'),
      '824.review-standards.json': at('11:39:59'),
      '825.implement.prompt.md': at('11:33:41'),
      '825.implement.json': at('11:36:00'),
      'run.json': at('11:39:58'),
      'log.txt': at('11:39:58'),
    },
    log: [
      '2026-10-27T11:32:32 run 20261027-113232: 4 ticket(s)',
      '2026-10-27T11:33:40 #827: waits for #824',
      '2026-10-27T11:39:58 #824 review-spec (codex)',
      '2026-10-27T11:39:58 #824 review-correctness (codex)',
    ],
    beatAgeMs: 2000,
    pidAlive: true,
    contents: { '824.plan.json': JSON.stringify({ files: ['runs.ts', 'api.ts', 'runs.test.ts'] }) },
  }
}

let fx = fixture()

function runJson() {
  return JSON.stringify({
    id: '20261027-113232',
    started: '2026-10-27T11:32:32',
    finished: fx.finished,
    pid: 4242,
    agents: { default: 'claude', review: 'codex' },
    prepared: ['824', '825', '826', '827'].map(id => ({ id, worktree: `/w/${id}` })),
    tickets: fx.tickets,
  })
}

const entry = (name: string, mtimeMs: number, kind = 'file') => ({ name, kind, size: name === 'run.json' ? runJson().length : 1, mtimeMs, isLink: false })

// Returns the mocked clock: advancing it fires the panel's refresh timer.
function project(on: any) {
  const clock = mock.clock(on, { now: fx.now })
  on('session.root', () => ({ value: '/repo' }))
  on('process.run', (_: unknown, e: any) => {
    const argv: string[] = e.argv
    if (argv[0] === 'kill') return { value: { exitCode: fx.pidAlive ? 0 : 1, stdout: '', stderr: '' } }
    if (argv.includes('--shortstat')) return { value: { exitCode: 0, stdout: ' 3 files changed, 120 insertions(+), 4 deletions(-)\n', stderr: '' } }
    if (argv.includes('ls-files')) return { value: { exitCode: 0, stdout: 'app/new.py\n', stderr: '' } }
    return { value: { exitCode: 0, stdout: '/repo/.git\n', stderr: '' } }
  })
  on('command.register', () => ({ value: { command: 'agent-loop-panel' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.status', () => ({ value: undefined }))
  on('fs.exists', (_: unknown, e: any) => ({ value: e.path === `${STATE}/config.json` || e.path === `${STATE}/runs` }))
  on('fs.list', (_: unknown, e: any) => {
    if (e.path === `${STATE}/runs`) return { value: [entry('20261027-113232', START, 'dir')] }
    const files = Object.entries(fx.files).map(([name, mtime]) => entry(name, mtime))
    if (fx.beatAgeMs !== null) files.push(entry('heartbeat.json', clock.now() - fx.beatAgeMs))
    return { value: files }
  })
  on('fs.stat', () => ({ value: { kind: 'file', size: 1, mtimeMs: fx.files['run.json'], isLink: false } }))
  on('fs.read', (_: unknown, e: any) => {
    if (e.path === `${RUN}/run.json`) return { value: runJson() }
    if (e.path === `${RUN}/log.txt`) return { value: fx.log.join('\n') + '\n' }
    const name = e.path.slice(RUN.length + 1)
    if (name in fx.contents) return { value: fx.contents[name] }
    return { deny: 'ENOENT' }
  })
  on('session.start', (_: unknown, e: any) => ({ cwd: e.cwd }))
  return clock
}

async function start($: any, on: any, change?: (f: Fixture) => void) {
  fx = fixture()
  change?.(fx)
  const clock = project(on)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  return clock
}

const text = async (ui: any, query: RegExp) => (await ui.find({ type: 'Text', text: query }))?.text as string | undefined

test('the pane shows a bar per phase, the run progress, and each ticket with its strip', async ($, on) => {
  await start($, on)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })

  expect(await text(ui, /run 20261027-113232/)).toMatch(/running · 7m28s/)
  expect((await text(ui, /^Plan \d/))).toMatch(/3\/4/)
  expect((await text(ui, /^Build \d/))).toMatch(/2\/2/) // #824 has moved on to review
  expect((await text(ui, /^Review \d/))).toMatch(/1\/2/)
  expect((await text(ui, /^Handoff \d/))).toMatch(/1\/2/)
  expect((await text(ui, /^Run \d/))).toMatch(/6\/12 steps/) // deferred #826 not counted

  const busy = await text(ui, /#824 Show runs/)
  expect(busy).toMatch(/review-correctness 2s, review-spec 2s/) // the reviewers still running, and for how long
  expect(busy).toMatch(/3 files \+120 −4, 1 new/)
  expect(busy).toMatch(/1 fix round/)
  expect(busy).toMatch(/high risk/)
  // the strip: each step with its duration; the review round shows its reviewers, one done
  expect(await text(ui, /✔ plan 1m08s \(3 files\) → ✔ implement 4m19s → ● review ●○○ 2s/)).toBeDefined()
  expect(await text(ui, /#826/)).toMatch(/overlaps #824 on runs.ts/)
  await ui.unmount()
})

test('a waiting ticket says whom it waits for and how long, and its strip shows the wait', async ($, on) => {
  await start($, on)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await text(ui, /#827 Archive runs/)).toMatch(/waits for #824 · 6m20s/)
  expect(await text(ui, /⏸ waited for #824 6m20s/)).toBeDefined()
  await ui.unmount()
})

test('a finished wait and a re-plan show on the strip, and the reason is gone once it moves on', async ($, on) => {
  await start($, on, f => {
    f.tickets['827'] = { ref: '#827', name: 'Archive runs', stage: 'implement', why: '' }
    Object.assign(f.files, {
      '827.plan2.prompt.md': at('11:36:01'),
      '827.plan2.json': at('11:37:00'),
      '827.implement.prompt.md': at('11:37:01'),
    })
  })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await text(ui, /⏸|✔ waited/)).toMatch(/✔ waited for #824 2m21s → ✔ re-plan 59s → ● implement 2m59s/)
  expect(await text(ui, /#827 Archive runs/)).not.toMatch(/waits for/)
  await ui.unmount()
})

test('the phases move within a second of the runner writing', async ($, on) => {
  const clock = await start($, on)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await text(ui, /^Review \d/))).toMatch(/1\/2/)

  // #824's reviewers finish and its handoff starts
  fx.tickets['824'] = { ...fx.tickets['824'], stage: 'handoff' }
  Object.assign(fx.files, {
    '824.review-spec.json': at('11:40:00'),
    '824.review-correctness.json': at('11:40:00'),
    '824.handoff.prompt.md': at('11:40:00'),
    'run.json': at('11:40:00'),
  })
  await clock.advance(1000)

  expect((await text(ui, /^Review \d/))).toMatch(/2\/2/)
  expect((await text(ui, /^Handoff \d/))).toMatch(/1\/2/)
  expect(await text(ui, /#824 Show runs/)).toMatch(/handoff 1s/)
  expect(await text(ui, /● review ●●● 2s → ● handoff 1s|✔ review ●●● 2s → ● handoff 1s/)).toBeDefined()
  await ui.unmount()
})

test('a long agent call with a live heartbeat is never stopped', async ($, on) => {
  await start($, on, f => {
    f.now = at('12:10:00') // run.json last written half an hour ago
    f.files['824.review-spec.log'] = f.now - 3000 // but the reviewer's log still moves
  })
  const band = await $.ui.mount({ ...BAND(8), surface: 'terminal' })
  const header = await text(band, /agent-loop/)
  expect(header).toMatch(/ running ·/)
  expect(header).not.toMatch(/stopped|quiet/)
  await band.unmount()
})

test('a live run with nothing written for 10 minutes is quiet, not stopped', async ($, on) => {
  await start($, on, f => {
    f.now = at('12:00:00')
  })
  const band = await $.ui.mount({ ...BAND(8), surface: 'terminal' })
  expect(await text(band, /agent-loop/)).toMatch(/quiet for 20m \(agents may still be working\)/)
  await band.unmount()
})

test('a stale heartbeat and a dead runner read as stopped, with the resume command', async ($, on) => {
  await start($, on, f => {
    f.beatAgeMs = 60_000
    f.pidAlive = false
  })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await text(ui, /run 20261027-113232/)).toMatch(/stopped · resume: agentloop.py run --resume 20261027-113232 --detach/)
  expect(await text(ui, /#824 Show runs/)).toMatch(/stopped at review-spec/) // no agent counts up in a dead run
  await ui.unmount()
})

test('a stale heartbeat alone is not enough: a live runner is still running', async ($, on) => {
  await start($, on, f => {
    f.beatAgeMs = null // a runner from before the heartbeat
  })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await text(ui, /run 20261027-113232/)).toMatch(/· running ·/)
  await ui.unmount()
})

test('a finished run says when and how it ended', async ($, on) => {
  await start($, on, f => {
    f.finished = '2026-10-27T11:39:59'
    f.tickets['824'] = { ...f.tickets['824'], stage: 'done', status: 'needs-human', why: 'still failing review after 2 fix round(s)' }
    f.tickets['827'] = { ...f.tickets['827'], stage: 'done', status: 'deferred', why: 'waits on #824, which did not finish ready' }
  })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await text(ui, /run 20261027-113232/)).toMatch(/finished 11:39 · 1 ready · 1 needs you · 2 deferred · 7m27s/)
  await ui.unmount()
})

test('an agent call that failed is not shown as running', async ($, on) => {
  await start($, on, f => {
    f.log.push('2026-10-27T11:39:59 #824 review-spec failed: codex timed out after 30 min')
  })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const busy = await text(ui, /#824 Show runs/)
  expect(busy).toMatch(/review-correctness 2s/)
  expect(busy).not.toMatch(/review-spec/)
  await ui.unmount()
})

test('a finished review round says what it found', async ($, on) => {
  await start($, on, f => {
    Object.assign(f.files, {
      '825.review-spec.prompt.md': at('11:36:01'),
      '825.review-spec.json': at('11:37:00'),
      '825.verify-1.prompt.md': at('11:37:01'),
      '825.verify-1.json': at('11:37:30'),
      '825.round0.json': at('11:37:30'),
    })
    f.contents['825.round0.json'] = JSON.stringify({
      findings: [{ severity: 'major' }, { severity: 'minor' }, { severity: 'minor' }],
      refuted: [{ severity: 'blocker' }],
    })
  })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await text(ui, /✔ review ●● 1m29s/)).toMatch(/✔ review ●● 1m29s \(1 major, 2 minor\)/) // refuted ones are not counted
  await ui.unmount()
})

test('when the run has ended, an agent that never answered is not shown running', async ($, on) => {
  await start($, on, f => {
    f.finished = '2026-10-27T11:39:59'
  })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await text(ui, /review ●○○/)).toMatch(/✖ review ●○○/)
  expect(await text(ui, /#824 Show runs/)).not.toMatch(/review-spec \d/)
  await ui.unmount()
})

test('a run that has just started is not stopped before its first heartbeat', async ($, on) => {
  await start($, on, f => {
    f.now = at('11:32:40') // eight seconds after it was created
    f.beatAgeMs = null
    f.pidAlive = false // and its pid not written yet
  })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await text(ui, /run 20261027-113232/)).toMatch(/· running ·/)
  await ui.unmount()
})

test('without a run the pane says so', async ($, on) => {
  on('session.root', () => ({ value: '/elsewhere' }))
  on('process.run', () => ({ value: { exitCode: 128, stdout: '', stderr: 'not a git repository' } }))
  on('fs.exists', () => ({ value: false }))
  on('clock.now', () => ({ value: START }))
  on('clock.every', () => ({ value: undefined }))
  on('command.register', () => ({ value: { command: 'agent-loop-panel' } }))
  on('ui.status', () => ({ value: undefined }))
  on('session.start', (_: unknown, e: any) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/elsewhere', surface: 'terminal', isInteractive: true })

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text' }))?.text).toBe('No agent-loop run in this project yet.')
  await ui.unmount()
})

test('the band above the prompt shows the run, one line per ticket', async ($, on) => {
  await start($, on)
  const band = await $.ui.mount({ ...BAND(8), surface: 'terminal' })
  expect(await text(band, /agent-loop/)).toMatch(/running · 7m28s · Plan 3\/4  Build 2\/2  Review 1\/2  Handoff 1\/2/)
  expect(await text(band, /#824/)).toMatch(/review-correctness 2s, review-spec 2s · 3 files \+120 −4, 1 new · 1 fix round · high risk/)
  expect(await text(band, /#825/)).toMatch(/✔ #825 Filter runs · ready$/) // a finished ticket: no diff
  await band.unmount()
})

test('a short band keeps the header and counts the rest', async ($, on) => {
  await start($, on)
  const band = await $.ui.mount({ ...BAND(3), surface: 'terminal' })
  expect(await text(band, /#824/)).toMatch(/#824/)
  expect((await band.find({ type: 'Text', text: /^\+[0-9]+ more$/ }))?.text).toBe('+3 more')
  await band.unmount()
})

test('without a run the band makes way', async ($, on) => {
  on('session.root', () => ({ value: '/elsewhere' }))
  on('process.run', () => ({ value: { exitCode: 128, stdout: '', stderr: '' } }))
  on('fs.exists', () => ({ value: false }))
  on('clock.every', () => ({ value: undefined }))
  on('clock.now', () => ({ value: START }))
  on('command.register', () => ({ value: { command: 'agent-loop-panel' } }))
  on('session.start', (_: unknown, e: any) => ({ cwd: e.cwd }))
  on('ui.render', ($: any, e: any) => {
    const { Text } = $.ui.resolve(e)
    return <Text>engine band</Text>
  })
  await $.session.start({ cwd: '/elsewhere', surface: 'terminal', isInteractive: true })

  const band = await $.ui.mount({ ...BAND(8), surface: 'terminal' })
  expect((await band.find({ type: 'Text' }))?.text).toBe('engine band')
  await band.unmount()
})
