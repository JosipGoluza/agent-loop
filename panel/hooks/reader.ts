import type { EngineInterface } from 'claude-code'

import type { Liveness, Phase, PhaseCount, RunningAgent, Snapshot, Step, TicketRow } from '../types'

// The run reader: the only code that knows the run folder. The runner writes
// <state>/runs/<id>/run.json, heartbeat.json every few seconds while it is alive, log.txt, and per
// agent call <ticket>.<label>.prompt.md when it starts, <ticket>.<label>.log while it runs and
// <ticket>.<label>.json when it finishes. Git gives the size of each ticket's change so far.

export const PHASES: readonly Phase[] = ['Plan', 'Build', 'Review', 'Handoff']
// The runner's own numbers (scripts/runner.py: HEARTBEAT_SECONDS, STALE_BEATS, QUIET_SECONDS).
const STALE_MS = 3 * 5 * 1000
export const QUIET_MS = 10 * 60 * 1000
const DIFF_EVERY_MS = 10 * 1000

type RunJson = {
  id?: string
  started?: string
  created?: string
  finished?: string | null
  pid?: number
  agents?: Record<string, string | null>
  prepared?: { id: string; ref?: string; worktree?: string }[]
  tickets?: Record<string, { ref?: string; name?: string; stage?: string; status?: string; rounds?: number; risk?: string; why?: string }>
}

type Entry = { name: string; size: number; mtimeMs: number }

// What a refresh can reuse while the run folder has not changed.
type Parsed = { dir: string; sig: string; run: RunJson; entries: Map<string, Entry>; log: string[] }

const cache: {
  stateDir?: string | null
  newest?: { name: string; mtimeMs: number; at: number }
  parsed?: Parsed
  diffs: Map<string, { at: number; value: string }>
  results: Map<string, { mtimeMs: number; summary: string }> // finished plan and review-round files, summed up
} = { diffs: new Map(), results: new Map() }

export function forget() {
  cache.stateDir = undefined
  cache.newest = undefined
  cache.parsed = undefined
  cache.diffs.clear()
  cache.results.clear()
}

const PICK_EVERY_MS = 5000 // how often to look for a newer run than the one shown

// What a finished step came to, in a few words: a plan's files, a review round's findings.
async function summarize($: EngineInterface, dir: string, entry: Entry): Promise<string> {
  const known = cache.results.get(entry.name)
  if (known && known.mtimeMs === entry.mtimeMs) return known.summary
  let summary = ''
  try {
    const data = JSON.parse(await $.fs.read(`${dir}/${entry.name}`))
    if (/\.plan\d*\.json$/.test(entry.name)) {
      const n = Array.isArray(data.files) ? data.files.length : 0
      summary = `${n} file${n === 1 ? '' : 's'}`
    } else {
      const found: { severity?: string }[] = Array.isArray(data.findings) ? data.findings : []
      const by = ['blocker', 'major', 'minor'].map(sev => [sev, found.filter(f => f.severity === sev).length] as const).filter(([, n]) => n)
      summary = by.length ? by.map(([sev, n]) => `${n} ${sev}`).join(', ') : 'no findings'
    }
  } catch {
    summary = ''
  }
  cache.results.set(entry.name, { mtimeMs: entry.mtimeMs, summary })
  return summary
}

const parent = (dir: string) => dir.replace(/\/[^/]+\/?$/, '') || '/'

async function findStateDir($: EngineInterface): Promise<string | null> {
  const root: string = await $.session.root()
  for (let dir = root; ; dir = parent(dir)) {
    if (await $.fs.exists(`${dir}/.agent-loop/config.json`)) return `${dir}/.agent-loop`
    if (dir === '/' || dir === parent(dir)) break
  }
  const git = await $.process.run(['git', '-C', root, 'rev-parse', '--path-format=absolute', '--git-common-dir'])
  const common = git.exitCode === 0 ? git.stdout.trim() : ''
  if (common && (await $.fs.exists(`${common}/agent-loop/config.json`))) return `${common}/agent-loop`
  return null
}

// How big the ticket's change is so far, staged or not, and the files it added.
async function diffSize($: EngineInterface, worktree: string): Promise<string> {
  const stat = await $.process.run(['git', '-C', worktree, 'diff', 'HEAD', '--shortstat'])
  const added = await $.process.run(['git', '-C', worktree, 'ls-files', '--others', '--exclude-standard'])
  const m = /(\d+) files? changed(?:, (\d+) insertions?\(\+\))?(?:, (\d+) deletions?\(-\))?/.exec(stat.stdout)
  const fresh = added.exitCode === 0 ? added.stdout.split('\n').filter(Boolean).length : 0
  const parts = m ? [`${m[1]} file${m[1] === '1' ? '' : 's'} +${m[2] ?? 0} −${m[3] ?? 0}`] : []
  if (fresh) parts.push(`${fresh} new`)
  return parts.join(', ')
}

async function cachedDiff($: EngineInterface, worktree: string, now: number): Promise<string> {
  const known = cache.diffs.get(worktree)
  if (known && now - known.at < DIFF_EVERY_MS) return known.value
  const value = await diffSize($, worktree)
  cache.diffs.set(worktree, { at: now, value })
  return value
}

export function phaseOf(stage: string): TicketRow['phase'] {
  if (stage === 'done' || stage === 'planned') return 'Done'
  if (stage === 'queued' || stage === 'waiting' || /^plan\d*$/.test(stage)) return 'Plan'
  if (stage === 'implement' || /^fix\d*$/.test(stage) || /^resolve\d*$/.test(stage)) return 'Build'
  if (/^handoff\d*$/.test(stage)) return 'Handoff'
  return 'Review' // review*, verify*, checks
}

// The step an agent label belongs to: the reviewers and verifiers of one round are one step.
function stepOf(label: string): { key: string; name: string } {
  let m: RegExpExecArray | null
  if ((m = /^plan(\d*)$/.exec(label))) return { key: label, name: m[1] ? 're-plan' : 'plan' }
  if ((m = /^(?:review|verify)(\d*)-/.exec(label))) {
    const round = Number(m[1] || 0)
    return { key: `review${round}`, name: round ? `review ${round + 1}` : 'review' }
  }
  if ((m = /^fix(\d+)$/.exec(label))) return { key: label, name: `fix ${m[1]}` }
  if (/^handoff\d*$/.test(label)) return { key: 'handoff', name: 'handoff' }
  if (/^resolve\d*$/.test(label)) return { key: 'resolve', name: 'resolve' }
  return { key: label, name: label }
}

const logTime = (line: string) => Date.parse(line.slice(0, 19)) // the runner logs local ISO seconds

function timeline(
  id: string,
  ref: string,
  stage: string,
  entries: Map<string, Entry>,
  log: string[],
  failed: Set<string>,
  lastChange: number,
  isOver: boolean, // the ticket or the run has ended: nothing of it still runs
  summaries: Map<string, string>,
): { steps: Step[]; running: RunningAgent[] } {
  const groups = new Map<string, { name: string; start: number; end: number; done: number; total: number; failed: number }>()
  const running: RunningAgent[] = []
  for (const [name, entry] of entries) {
    if (!name.startsWith(`${id}.`) || !name.endsWith('.prompt.md')) continue
    const label = name.slice(id.length + 1, -'.prompt.md'.length)
    const result = entries.get(`${id}.${label}.json`)
    const { key, name: stepName } = stepOf(label)
    const g = groups.get(key) ?? { name: stepName, start: entry.mtimeMs, end: 0, done: 0, total: 0, failed: 0 }
    g.start = Math.min(g.start, entry.mtimeMs)
    g.total++
    if (result) {
      g.done++
      g.end = Math.max(g.end, result.mtimeMs)
    } else if (isOver || failed.has(`${ref} ${label}`)) {
      g.failed++
      g.end = Math.max(g.end, entry.mtimeMs)
    } else {
      running.push({ label, startMs: entry.mtimeMs })
    }
    groups.set(key, g)
  }

  const steps: Step[] = [...groups.entries()].map(([key, g]) => {
    const isOpen = g.done + g.failed < g.total
    const state: Step['state'] = isOpen ? 'running' : g.failed ? 'failed' : 'done' // a failed reviewer fails its round
    const round = /^review(\d+)$/.exec(key)
    const result = state === 'done' ? summaries.get(round ? `${id}.round${round[1]}.json` : `${id}.${key}.json`) : undefined
    return {
      name: g.name,
      state,
      startMs: g.start,
      endMs: isOpen ? null : g.end,
      ...(key.startsWith('review') ? { marks: { done: g.done, total: g.total } } : {}),
      ...(result ? { result } : {}),
    }
  })

  // Waits come from the log: "<ref>: waits for X" until the ticket's next step starts.
  for (const line of log) {
    const m = /^\S+ (\S+): waits for (.+)$/.exec(line)
    if (!m || m[1] !== ref) continue
    const start = logTime(line)
    if (Number.isNaN(start)) continue
    const next = steps.filter(s => s.startMs >= start).sort((a, b) => a.startMs - b.startMs)[0]
    const isWaiting = !next && stage === 'waiting' && !isOver
    steps.push({ name: 'waited', state: isWaiting ? 'waiting' : 'done', startMs: start, endMs: isWaiting ? null : (next?.startMs ?? lastChange), note: m[2] })
  }
  steps.sort((a, b) => a.startMs - b.startMs)
  running.sort((a, b) => a.label.localeCompare(b.label))
  return { steps, running }
}

async function readParsed($: EngineInterface, dir: string): Promise<Parsed | null> {
  const listing = await $.fs.list(dir)
  const sig = listing
    .filter(e => e.kind === 'file' && e.name !== 'heartbeat.json')
    .map(e => `${e.name}:${e.size}:${e.mtimeMs}`)
    .sort()
    .join('|')
  const entries = new Map(listing.filter(e => e.kind === 'file').map(e => [e.name, { name: e.name, size: e.size, mtimeMs: e.mtimeMs }]))
  if (cache.parsed?.dir === dir && cache.parsed.sig === sig) return { ...cache.parsed, entries } // only the heartbeat moved
  let run: RunJson
  try {
    run = JSON.parse(await $.fs.read(`${dir}/run.json`))
  } catch {
    return cache.parsed?.dir === dir ? cache.parsed : null // caught mid-write on an old runner; the next refresh reads it
  }
  const log = (await $.fs.read(`${dir}/log.txt`).catch(() => '')).split('\n').filter(Boolean)
  cache.parsed = { dir, sig, run, entries, log }
  return cache.parsed
}

async function pidAlive($: EngineInterface, pid: number | undefined): Promise<boolean> {
  if (!pid) return false
  const r = await $.process.run(['kill', '-0', String(pid)]).catch(() => ({ exitCode: 1 }))
  return r.exitCode === 0
}

export async function load($: EngineInterface): Promise<Snapshot | null> {
  if (cache.stateDir === undefined) cache.stateDir = await findStateDir($)
  if (!cache.stateDir) return null
  const runsDir = `${cache.stateDir}/runs`
  if (!(await $.fs.exists(runsDir))) return null

  // The newest run: the run.json written last. Looked up again every few seconds, not every tick.
  const now = await $.clock.now()
  if (!cache.newest || now - cache.newest.at >= PICK_EVERY_MS) {
    let newest: { name: string; mtimeMs: number } | undefined
    for (const entry of await $.fs.list(runsDir)) {
      if (entry.kind !== 'dir') continue
      const stat = await $.fs.stat(`${runsDir}/${entry.name}/run.json`).catch(() => undefined)
      if (stat && (!newest || stat.mtimeMs > newest.mtimeMs)) newest = { name: entry.name, mtimeMs: stat.mtimeMs }
    }
    cache.newest = newest && { ...newest, at: now }
  }
  const newest = cache.newest
  if (!newest) return null
  const dir = `${runsDir}/${newest.name}`
  const parsed = await readParsed($, dir)
  if (!parsed) return null
  const { run, entries, log } = parsed

  const changes = [...entries.values()].filter(e => e.name === 'run.json' || e.name === 'log.txt' || e.name.endsWith('.log')).map(e => e.mtimeMs)
  const lastChange = Math.max(0, ...changes)
  const startedMs = Date.parse(run.started ?? run.created ?? '') || entries.get('run.json')?.mtimeMs || lastChange
  const finishedMs = run.finished ? Date.parse(run.finished) || lastChange : null
  const beat = entries.get('heartbeat.json')?.mtimeMs
  let liveness: Liveness
  if (finishedMs !== null) liveness = 'finished'
  // a run just created has no heartbeat yet, and for a moment no pid: not stopped
  else if ((beat === undefined || now - beat > STALE_MS) && now - startedMs > STALE_MS && !(await pidAlive($, run.pid))) liveness = 'stopped'
  else liveness = now - lastChange >= QUIET_MS ? 'quiet' : 'running'

  // An agent call that failed leaves a prompt without a result: the log says so.
  const failed = new Set<string>()
  for (const line of log) {
    const m = /^\S+ (\S+) (\S+) failed: /.exec(line)
    if (m) failed.add(`${m[1]} ${m[2]}`)
  }
  const order = (run.prepared ?? []).map(t => t.id)
  const ids = [...order, ...Object.keys(run.tickets ?? {}).filter(id => !order.includes(id))]
  const refs = new Map(ids.map(id => [id, run.tickets?.[id]?.ref ?? `#${id}`]))

  const summaries = new Map<string, string>()
  for (const entry of entries.values()) {
    if (/\.(plan\d*|round\d+)\.json$/.test(entry.name)) summaries.set(entry.name, await summarize($, dir, entry))
  }

  const tickets: TicketRow[] = []
  for (const id of ids) {
    const t = run.tickets?.[id] ?? {}
    const stage = t.stage ?? 'queued'
    const ref = refs.get(id) as string
    const phase = phaseOf(stage)
    const isOver = phase === 'Done' || liveness === 'finished' || liveness === 'stopped'
    const { steps, running } = timeline(id, ref, stage, entries, log, failed, lastChange, isOver, summaries)
    const worktree = run.prepared?.find(p => p.id === id)?.worktree
    tickets.push({
      id,
      ref,
      name: t.name ?? '',
      phase,
      stage,
      status: t.status ?? '',
      rounds: t.rounds ?? 0,
      risk: t.risk === 'high' ? 'high' : 'normal',
      why: t.why ?? '',
      running,
      steps,
      diff: worktree && phase !== 'Done' && phase !== 'Plan' ? await cachedDiff($, worktree, now) : '',
    })
  }

  // A ticket is in the batch once its implementer started; the later phases count only those.
  const built = tickets.filter(t => entries.has(`${t.id}.implement.prompt.md`) || (t.phase !== 'Plan' && t.status !== 'deferred'))
  const index = (t: TicketRow) => (t.phase === 'Done' ? PHASES.length : PHASES.indexOf(t.phase))
  const phases: PhaseCount[] = PHASES.map((name, i) => {
    const pool = name === 'Plan' ? tickets : built
    return { name, done: pool.filter(t => index(t) > i).length, total: pool.length }
  })
  const counted = tickets.filter(t => t.status !== 'deferred')
  const progress = { done: counted.reduce((n, t) => n + index(t), 0), total: counted.length * PHASES.length }
  const counts = {
    ready: tickets.filter(t => t.status === 'ready' || t.status === 'planned').length,
    needsHuman: tickets.filter(t => t.status === 'needs-human').length,
    deferred: tickets.filter(t => t.status === 'deferred').length,
  }

  const tools = Object.entries(run.agents ?? {})
    .filter(([, tool]) => tool)
    .map(([stage, tool]) => `${stage}=${tool}`)
    .join(' ')
  const isLive = liveness === 'running' || liveness === 'quiet'
  return {
    runId: run.id ?? newest.name,
    liveness,
    startedMs,
    lastChangeMs: lastChange,
    finishedMs,
    nowMs: isLive ? now : (finishedMs ?? lastChange),
    tools,
    phases,
    progress,
    counts,
    tickets,
    log: log.slice(-4).map(line => line.replace(/^\d{4}-\d\d-\d\dT/, '')),
  }
}
