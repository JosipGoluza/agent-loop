import type { ElementTable } from 'claude-code'

import type { Liveness, Snapshot, Step, TicketRow } from '../types'

// The views: pure functions of the snapshot. No reads here.

// 48s, 3m05s, 14m, 1h02m
export function short(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 10) return `${m}m${String(s % 60).padStart(2, '0')}s`
  if (m < 60) return `${m}m`
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m`
}

// The run's elapsed time in the header: 7m28s, 36m20s, 1h02m
export function elapsed(s: Snapshot): string {
  const end = s.finishedMs ?? (s.liveness === 'stopped' ? s.lastChangeMs : s.nowMs)
  const sec = Math.max(0, Math.round((end - s.startedMs) / 1000))
  const m = Math.floor(sec / 60)
  if (m >= 60) return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m`
  return sec < 60 ? `${sec}s` : `${m}m${String(sec % 60).padStart(2, '0')}s`
}

const clock = (ms: number) => {
  const d = new Date(ms)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

export const livenessColor: Record<Liveness, string> = { running: 'suggestion', quiet: 'warning', stopped: 'error', finished: 'success' }

export function livenessLabel(s: Snapshot): string {
  if (s.liveness === 'running') return 'running'
  if (s.liveness === 'quiet') return `quiet for ${short(s.nowMs - s.lastChangeMs)} (agents may still be working)`
  if (s.liveness === 'stopped') return `stopped · resume: agentloop.py run --resume ${s.runId} --detach`
  const c = s.counts
  const parts = [`${c.ready} ready`, c.needsHuman ? `${c.needsHuman} need${c.needsHuman === 1 ? 's' : ''} you` : '', c.deferred ? `${c.deferred} deferred` : '']
  return `finished ${s.finishedMs ? clock(s.finishedMs) : ''} · ${parts.filter(Boolean).join(' · ')}`
}

export const icon = (t: TicketRow) =>
  t.status === 'ready' || t.status === 'planned' ? '✔' : t.status === 'needs-human' ? '✖' : t.status === 'deferred' ? '↷' : t.stage === 'waiting' ? '⏸' : '●'
export const tone = (t: TicketRow) =>
  t.status === 'ready' || t.status === 'planned' ? 'success' : t.status === 'needs-human' ? 'error' : t.status === 'deferred' || t.stage === 'waiting' ? 'warning' : 'suggestion'

// What the ticket is doing now: the agents running with how long, whom it waits for, or its outcome.
export function detail(t: TicketRow, s: Snapshot): string {
  let now: string
  if (t.phase === 'Done') now = t.why || t.status
  else if (t.stage === 'waiting') {
    const wait = t.steps.find(x => x.state === 'waiting')
    now = (t.why || 'waiting') + (wait ? ` · ${short(s.nowMs - wait.startMs)}` : '')
  } else if (t.running.length) now = t.running.map(a => `${a.label} ${short(s.nowMs - a.startMs)}`).join(', ')
  else now = s.liveness === 'stopped' ? `stopped at ${t.stage}` : t.stage
  return now + (t.diff ? ` · ${t.diff}` : '') + (t.rounds ? ` · ${t.rounds} fix round${t.rounds > 1 ? 's' : ''}` : '')
}

const glyph: Record<Step['state'], string> = { done: '✔', running: '●', waiting: '⏸', failed: '✖' }

// The ticket's strip: each step with its duration, the current one counting up.
export function strip(t: TicketRow, s: Snapshot): string {
  return t.steps
    .map(step => {
      const end = step.endMs ?? s.nowMs
      const marks = step.marks ? ` ${'●'.repeat(step.marks.done)}${'○'.repeat(step.marks.total - step.marks.done)}` : ''
      const name = step.note ? `${step.name} for ${step.note}` : step.name
      return `${glyph[step.state]} ${name}${marks} ${short(end - step.startMs)}${step.result ? ` (${step.result})` : ''}`
    })
    .join(' → ')
}

function ticketLine(el: ElementTable, t: TicketRow, s: Snapshot) {
  const { Text } = el
  return (
    <Text wrap="truncate-end">
      <Text color={tone(t)}>{icon(t)} </Text>
      <Text bold>{t.ref}</Text>
      <Text> {t.name} </Text>
      <Text dimColor>· {detail(t, s)}</Text>
      {t.risk === 'high' && <Text color="warning"> · high risk</Text>}
    </Text>
  )
}

// The band above the prompt: a header line and one line per ticket, as many as fit.
export function band(el: ElementTable, s: Snapshot, maxRows: number) {
  const { Box, Text } = el
  const rows = Math.max(1, maxRows - 1) // one for the header
  const shown = s.tickets.length > rows ? s.tickets.slice(0, rows - 1) : s.tickets
  const phases = s.phases.map(p => `${p.name} ${p.done}/${p.total}`).join('  ')
  return (
    <Box flexDirection="column">
      <Text wrap="truncate-end">
        <Text bold>agent-loop</Text>
        <Text color={livenessColor[s.liveness]}> {livenessLabel(s)}</Text>
        <Text dimColor> · {elapsed(s)} · {phases} · /agent-loop-panel for more</Text>
      </Text>
      {shown.map(t => ticketLine(el, t, s))}
      {shown.length < s.tickets.length && <Text dimColor>+{s.tickets.length - shown.length} more</Text>}
    </Box>
  )
}

// The pane: header with the run's progress, a bar per phase, each ticket with its strip, the log.
export function pane(el: ElementTable, s: Snapshot) {
  const { Box, Text, Progress } = el
  return (
    <Box flexDirection="column">
      <Text wrap="truncate-end">
        <Text bold>run {s.runId}</Text>
        <Text color={livenessColor[s.liveness]}> · {livenessLabel(s)}</Text>
        <Text dimColor> · {elapsed(s)}{s.tools ? ` · ${s.tools}` : ''}</Text>
      </Text>
      <Progress label="Run" value={s.progress.done} max={s.progress.total || 1} valueText={`${s.progress.done}/${s.progress.total} steps`} />
      <Box flexDirection="row" marginTop={1}>
        <Box flexDirection="column" width={30} borderStyle="round" borderDimColor paddingX={1}>
          <Text bold>Phases</Text>
          {s.phases.map(p => {
            const isDone = p.total > 0 && p.done === p.total
            return (
              <Progress
                label={p.name}
                value={p.done}
                max={p.total || 1}
                valueText={`${p.done}/${p.total}`}
                color={isDone ? 'success' : undefined}
              />
            )
          })}
        </Box>
        <Box flexDirection="column" flexGrow={1} borderStyle="round" borderDimColor paddingX={1}>
          <Text bold>Tickets · {s.tickets.length}</Text>
          {s.tickets.map(t => (
            <Box flexDirection="column">
              {ticketLine(el, t, s)}
              {t.steps.length > 0 && (
                <Text dimColor wrap="truncate-end">
                  {'  '}
                  {strip(t, s)}
                </Text>
              )}
            </Box>
          ))}
        </Box>
      </Box>
      {s.log.map(line => (
        <Text dimColor wrap="truncate-end">
          {line}
        </Text>
      ))}
    </Box>
  )
}
