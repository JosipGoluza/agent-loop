import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, UiPressArgument } from 'claude-code'

import type { Nav, NavItem, Snapshot } from '../types'

import { back, EMPTY, escaped, focused, kindOf, moved, opened, rows, screen, top } from './nav'
import { forget, load, loadDetail } from './reader'
import { band, pane } from './views'
import type { Act } from './views'

// A live view of the newest agent-loop run in this project. reader.ts turns the run folder into a
// snapshot, and the opened ticket or agent into its detail; nav.ts says what the keys do; views.tsx
// draws it. This module keeps that state, refreshes it, and hooks the band, the pane and its keys.

const PANE = 'agent-loop'
const TICK_MS = 1000 // a live run refreshes every second: only what changed is read again
const IDLE_MS = 5000 // a finished or stopped run, or none, every five
const BAND_AFTER_MS = 30 * 60 * 1000 // the band shows a finished or stopped run this long, then makes way

// Change a tag when its value changes shape: it declines what an earlier version stored.
const snapshot = atom({ plugin: 'agent-loop', key: 'snapshot' } as const, null, { shape: 'snapshot-6' })
const nav = atom({ plugin: 'agent-loop', key: 'nav' } as const, EMPTY, { shape: 'nav-1' })
const detail = atom({ plugin: 'agent-loop', key: 'detail' } as const, null, { shape: 'detail-1' })

let lastLoad = 0
let inFlight: Promise<void> | null = null // a slow refresh (git in many worktrees) must not overlap the next

// The detail of what is open, read again: on each refresh while it shows, and when it opens.
async function refreshDetail($: EngineInterface) {
  const item = top(await read($, nav))
  const s = await read($, snapshot)
  const next = item && s ? await loadDetail($, item, s) : null
  const before = await read($, detail)
  if (JSON.stringify(before) !== JSON.stringify(next)) await update($, detail, () => next)
}

async function refresh($: EngineInterface, force: boolean) {
  const before = await read($, snapshot)
  const now = await $.clock.now()
  const isLive = before?.liveness === 'running' || before?.liveness === 'quiet'
  if (!force && !isLive && now - lastLoad < IDLE_MS) return
  lastLoad = now
  const next = await load($)
  if (JSON.stringify(before) !== JSON.stringify(next)) await update($, snapshot, () => next)
  await openOnStart($, next)
  await refreshDetail($)
}

// The run seen at the last refresh; undefined until the session's first look.
let seen: { runId: string; isLive: boolean } | null | undefined

// A sprint started (a new run, or a stopped or planned one resumed) opens the pane by itself. The
// run already there when the session starts does not: /agent-loop-panel opens that one.
async function openOnStart($: EngineInterface, s: Snapshot | null) {
  const isLive = s !== null && (s.liveness === 'running' || s.liveness === 'quiet')
  const isStart = seen !== undefined && s !== null && isLive && (seen === null || seen.runId !== s.runId || !seen.isLive)
  seen = s ? { runId: s.runId, isLive } : null
  if (isStart) await $.ui.open({ id: PANE, title: 'agent-loop', closeOnEscape: true })
}

async function tick($: EngineInterface, force = false) {
  if (inFlight) {
    if (!force) return
    await inFlight
  }
  inFlight = refresh($, force).finally(() => {
    inFlight = null
  })
  return inFlight
}

// Moves the pane's focus ring onto a row; the state remembers it either way, for the pointer and
// for the way back.
async function focusRow($: EngineInterface, key: string | undefined) {
  if (!key) return
  await update($, nav, n => focused(n, key))
  // The ▸ pointer follows the state either way; the ring moves where the surface can move it.
  await $.ui.focus({ requestId: PANE, key }).catch(() => undefined)
}

async function setNav($: EngineInterface, change: (n: Nav) => Nav) {
  const before = await read($, nav)
  const after = change(before)
  await update($, nav, () => after)
  if (screen(before) !== screen(after)) {
    await refreshDetail($)
    await focusRow($, after.focus[screen(after)]) // back where the person was on that screen
  }
}

async function move($: EngineInterface, delta: number) {
  const n = await read($, nav)
  const s = await read($, snapshot)
  if (!s) return
  await focusRow($, moved(n, rows(s, n, await read($, detail)), delta))
}

function actions($: EngineInterface): Act {
  return {
    open: (item: NavItem, from: string) => setNav($, n => opened(n, item, from)),
    move: delta => move($, delta),
    back: () => setNav($, back),
    help: () => setNav($, n => ({ ...n, help: !n.help })),
    filter: () => setNav($, n => ({ ...n, filtering: true, help: false })),
    setFilter: (value, done) => setNav($, n => ({ ...n, filter: value.trim(), filtering: !done })),
    expand: () => setNav($, n => ({ ...n, expanded: !n.expanded })),
    copy: async (text: string, e: UiPressArgument) => {
      const r = await $.ui.copy({ text, surface: e.surface })
      await $.ui.toast(r.isCopied ? `Copied ${text}` : `Could not copy: ${r.reason}`)
    },
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'agent-loop-panel', description: 'Show the live progress of the agent-loop run' })
    forget()
    seen = undefined // the run already there is not a start
    await tick($, true)
    $.clock.every(TICK_MS, () => void tick($))
    return next(e)
  })

  on('command.run', { command: 'agent-loop-panel' }, async $ => {
    forget() // the session may have moved into a project since it started
    await tick($, true)
    const opened = await $.ui.open({ id: PANE, title: 'agent-loop', focus: true, closeOnEscape: true })
    if (!(await read($, snapshot))) return { text: 'No agent-loop run in this project yet. The pane updates when one starts.' }
    return { text: opened.isPlaced ? 'agent-loop pane opened. ? lists the keys.' : 'agent-loop pane is waiting for a wider terminal.' }
  })

  // Escape undoes one layer (help, filter, screen) before it closes the pane; the arrows move
  // between rows where there are rows. A key hook has 50 ms: it decides from one read, answers at
  // once, and does the work after. Other keys never reach these hooks: hotkeys, Tab, scrolling.
  on('ui.key', { component: 'Pane', requestId: PANE, key: 'escape' }, async ($, e, next) => {
    const after = escaped(await read($, nav))
    if (!after) return next(e)
    void setNav($, () => after)
    return {}
  })
  for (const key of ['up', 'down'] as const) {
    on('ui.key', { component: 'Pane', requestId: PANE, key }, async ($, e, next) => {
      const n = await read($, nav)
      if (kindOf(n) === 'agent' || n.filtering) return next(e) // there the arrows scroll, or edit the field
      void move($, key === 'down' ? 1 : -1)
      return {}
    })
  }

  // The ring moved onto a row (Tab, a click, a press): remember it for the pointer and the way back.
  on('ui.focus', { component: 'Pane', requestId: PANE }, async ($, e, next) => {
    if (e.element && (e.element.startsWith('t:') || e.element.startsWith('a:'))) {
      const key = e.element
      await update($, nav, n => (n.focus[screen(n)] === key ? n : focused(n, key)))
    }
    return next(e)
  })

  // The band above the prompt: compact, at the bottom in every layout.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const s = await read($, snapshot)
    const now = await $.clock.now()
    const isLive = s !== null && (s.liveness === 'running' || s.liveness === 'quiet')
    const isRecent = s !== null && (isLive || now - (s.finishedMs ?? s.lastChangeMs) < BAND_AFTER_MS)
    if (!s || !isRecent || e.props.hasSurvey) return next(e)
    return band($.ui.resolve(e), s, e.props.maxRows)
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const el = $.ui.resolve(e)
    const s = await read($, snapshot)
    if (!s) return <el.Text dimColor>No agent-loop run in this project yet.</el.Text>
    return pane(el, s, { nav: await read($, nav), detail: await read($, detail), cols: e.props.bodyColumns, act: actions($) })
  })
}
