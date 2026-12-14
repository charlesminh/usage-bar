import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, SessionUsage } from 'claude-code'

import type { Limits, Meta, StoredLimits, Window } from '../types'

const limits = atom({ plugin: 'usage-bar', key: 'limits' } as const, {
  windows: [],
  asOf: null,
  isLive: false,
  hasReplied: false,
} as Limits)
const meta = atom({ plugin: 'usage-bar', key: 'meta' } as const, {} as Meta)

const STORE_KEY = 'limits'
// What 0.4.0 stored: the windows alone, with no time read.
const LEGACY_STORE_KEY = 'lastWindows'
const LABELS: Record<string, string> = { five_hour: '5H', seven_day: '7D', spend_limit: '$' }
const WINDOW_MS: Record<string, number> = { five_hour: 5 * 3600_000, seven_day: 7 * 86400_000 }
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
// The windows a placeholder band shows before any figures are known.
const PLACEHOLDER_KINDS = ['five_hour', 'seven_day']
// Figures this old or older carry an "as of" note.
const STALE_MS = 15 * 60_000
// How often the band redraws (countdowns, pace, age): local only, no requests.
const TICK_MS = 60_000

// Bar cells: filled and empty segments, and the "now" cell.
const ON = '▰'
const OFF = '▱'

// Palette: mid-tone colors that read on light and dark backgrounds alike.
const C = {
  green: '#3fb950',
  lime: '#8cc83c',
  amber: '#d29922',
  orange: '#e8743b',
  red: '#f0524f',
  blue: '#4c9cf5',
  violet: '#a371f7',
  track: '#8b949e',
}
const STOPS: [number, string][] = [
  [0, C.green],
  [0.45, C.lime],
  [0.65, C.amber],
  [0.82, C.orange],
  [1, C.red],
]

const hex = (c: string) => [1, 3, 5].map(i => parseInt(c.slice(i, i + 2), 16))
const toHex = (rgb: number[]) => `#${rgb.map(v => Math.round(v).toString(16).padStart(2, '0')).join('')}`

// Heat color for a fraction 0–1: green, through amber, to red.
function heat(f: number): string {
  const x = Math.max(0, Math.min(1, f))
  for (let i = 1; i < STOPS.length; i++) {
    const [p1, c1] = STOPS[i]!
    const [p0, c0] = STOPS[i - 1]!
    if (x <= p1) {
      const t = (x - p0) / (p1 - p0 || 1)
      const a = hex(c0)
      const b = hex(c1)
      return toHex(a.map((v, k) => v + ((b[k] ?? v) - v) * t))
    }
  }
  return C.red
}

const label = (w: Window) => LABELS[w.kind] ?? w.kind
const formatPct = (n: number) => `${n < 10 && n % 1 !== 0 ? n.toFixed(1) : Math.round(n)}%`

// How far through the window we are, 0–100, when its length is known.
function elapsedPct(w: Window, now: number): number | null {
  const len = WINDOW_MS[w.kind]
  if (!len || !w.resetsAt) return null
  const left = Date.parse(w.resetsAt) - now
  if (!Number.isFinite(left)) return null
  return Math.max(0, Math.min(100, 100 - (left / len) * 100))
}

function duration(ms: number): string {
  const mins = Math.max(0, Math.round(ms / 60000))
  if (mins < 60) return `${mins}m`
  const hours = Math.floor(mins / 60)
  if (hours < 48) return `${hours}h ${mins % 60}m`
  return `${Math.floor(hours / 24)}d ${hours % 24}h`
}

// A short age: 4m, 3h, 2d.
function age(ms: number): string {
  const mins = Math.max(0, Math.floor(ms / 60000))
  if (mins < 1) return '<1m'
  if (mins < 60) return `${mins}m`
  const hours = Math.floor(mins / 60)
  if (hours < 48) return `${hours}h`
  return `${Math.floor(hours / 24)}d`
}

// Local clock time, with the weekday when it is not today.
function clockAt(ms: number, now: number): string {
  const d = new Date(ms)
  const h = d.getHours()
  const m = d.getMinutes()
  const t = `${h % 12 || 12}${m ? `:${String(m).padStart(2, '0')}` : ''}${h < 12 ? 'am' : 'pm'}`
  return new Date(now).toDateString() === d.toDateString() ? t : `${DAYS[d.getDay()]} ${t}`
}

// Usage against time elapsed; when ahead, when the limit would be hit at this rate.
function pace(w: Window, now: number): { text: string; color: string } | null {
  if (w.percentUsed >= 100) return { text: '● limit reached', color: C.red }
  const elapsed = elapsedPct(w, now)
  const len = WINDOW_MS[w.kind]
  if (elapsed === null || !len || !w.resetsAt) return null
  const diff = w.percentUsed - elapsed
  if (diff > 10 && w.percentUsed > 0 && elapsed > 0) {
    const start = Date.parse(w.resetsAt) - len
    const rate = w.percentUsed / (now - start)
    const hitAt = now + (100 - w.percentUsed) / rate
    if (hitAt < Date.parse(w.resetsAt)) {
      return { text: `▲ out ~${clockAt(hitAt, now)}`, color: diff > 25 ? C.red : C.orange }
    }
    return { text: '▲ ahead of pace', color: C.amber }
  }
  if (diff < -15) return { text: '● plenty left', color: C.green }
  return { text: '● on pace', color: C.blue }
}

function resetText(w: Window, now: number): string {
  if (!w.resetsAt) return ''
  const at = Date.parse(w.resetsAt)
  if (!Number.isFinite(at) || at <= now) return 'resetting'
  return `↻ ${duration(at - now)} · ${clockAt(at, now)}`
}

const clean = (ws: readonly Window[]): Window[] =>
  ws
    .filter(w => w && typeof w.kind === 'string' && typeof w.percentUsed === 'number')
    .map(w => ({ kind: w.kind, percentUsed: w.percentUsed, ...(w.resetsAt ? { resetsAt: w.resetsAt } : {}) }))

const statusText = (ws: Window[]) => ws.map(w => `${label(w)} ${Math.round(w.percentUsed)}%`).join(' · ')

// The last figures any session of this install read, or null. Reads 0.4.0's key too.
async function loadStored($: EngineInterface): Promise<{ windows: Window[]; asOf: number | null } | null> {
  const v = (await $.store.get(STORE_KEY)) as StoredLimits | undefined
  if (v && Array.isArray(v.windows) && v.windows.length > 0) {
    return { windows: clean(v.windows), asOf: typeof v.asOf === 'number' ? v.asOf : null }
  }
  const legacy = (await $.store.get(LEGACY_STORE_KEY)) as Window[] | undefined
  if (Array.isArray(legacy) && legacy.length > 0) return { windows: clean(legacy), asOf: null }
  return null
}

// Takes what the store holds when it is newer than what this session shows.
async function adoptStored($: EngineInterface) {
  const stored = await loadStored($)
  if (!stored || stored.windows.length === 0) return
  await update($, limits, cur => {
    const isNewer = cur.windows.length === 0 || (stored.asOf !== null && (cur.asOf === null || stored.asOf > cur.asOf))
    return isNewer ? { ...cur, windows: stored.windows, asOf: stored.asOf } : cur
  })
  const cur = await read($, limits)
  if (cur.windows.length > 0) $.ui.status(statusText(cur.windows))
}

// Account limits are shared by every chat, so the reading goes to the store as well.
async function saveLive($: EngineInterface, ws: readonly Window[]) {
  const windows = clean(ws)
  if (windows.length === 0) return
  const asOf = await $.clock.now()
  await update($, limits, cur => ({ ...cur, windows, asOf, isLive: true }))
  const stored: StoredLimits = { windows, asOf }
  await $.store.set(STORE_KEY, stored)
  $.ui.status(statusText(windows))
}

async function saveMeta($: EngineInterface, u: Pick<SessionUsage, 'context' | 'cost'>) {
  await update($, meta, () => ({ contextPct: u.context?.percent, usd: u.cost?.usd }))
}

type Row = {
  key: string
  head: string
  pct: string
  used: number | null
  reset: string
  pace: { text: string; color: string } | null
  elapsed: number | null
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const result = await next(e)
    await adoptStored($)
    const usage = await $.session.usage()
    await saveLive($, usage.rateLimits)
    await saveMeta($, usage)
    // Redraw once a minute for the countdowns and the age note, and pick up
    // figures another chat has read since. Local reads only: no requests, no tokens.
    $.clock.every(TICK_MS, () => {
      adoptStored($)
        .catch(() => undefined)
        .finally(() => $.ui.invalidate('ui.render'))
    })
    return result
  })

  on('session.measure', async ($, e, next) => {
    if (e.changed.includes('rateLimits')) await saveLive($, e.rateLimits)
    if (e.changed.includes('context') || e.changed.includes('cost')) await saveMeta($, e)
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    await update($, limits, cur => (cur.hasReplied ? cur : { ...cur, hasReplied: true }))
    return next(e)
  })

  // Drawn always: before the first reply, while a survey is up, with old figures.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const lim = await read($, limits)
    const { Box, Text } = $.ui.resolve(e)
    const now = await $.clock.now()
    const m = await read($, meta)
    const cols = Math.max(40, e.props.bodyColumns || e.viewport?.columns || 100)

    const hasFigures = lim.windows.length > 0
    // A window whose reset has passed since its figure was read says nothing about now.
    const isPastReset = (w: Window) => !!w.resetsAt && Date.parse(w.resetsAt) <= now
    let rows: Row[] = hasFigures
      ? lim.windows.map(w =>
          isPastReset(w)
            ? { key: w.kind, head: `${label(w)} `, pct: ' —', used: null, reset: '↻ reset', pace: null, elapsed: null }
            : {
          key: w.kind,
          head: `${label(w)} `,
          pct: ` ${formatPct(w.percentUsed)}`,
          used: Math.max(0, Math.min(100, w.percentUsed)),
          reset: resetText(w, now),
          pace: pace(w, now),
          elapsed: elapsedPct(w, now),
              },
        )
      : PLACEHOLDER_KINDS.map(kind => ({
          key: kind,
          head: `${LABELS[kind]} `,
          pct: ' —',
          used: null,
          reset: '',
          pace: null,
          elapsed: null,
        }))

    // A dim note on where the figures stand.
    let note = ''
    if (!hasFigures) note = lim.hasReplied ? 'no limit data yet' : 'waiting for first reply'
    else if (lim.asOf === null) note = 'last known'
    else if (!lim.isLive || now - lim.asOf >= STALE_MS) note = `as of ${age(now - lim.asOf)} ago`

    const extras: { text: string; color: string; isDim?: boolean }[] = []
    if (typeof m.contextPct === 'number') {
      extras.push({ text: `◔ ctx ${Math.round(m.contextPct)}%`, color: heat(m.contextPct / 100) })
    } else {
      extras.push({ text: '◔ ctx —', color: C.track, isDim: true })
    }
    if (typeof m.usd === 'number' && m.usd > 0) extras.push({ text: `$${m.usd.toFixed(2)}`, color: C.violet })

    const SEP = '   '
    const MIN_CELLS = 6
    // Whatever the text leaves goes to the bars, shared evenly; when that is too
    // little, the least needed text goes first so the line never wraps.
    const room = () => {
      const textLen = rows.reduce(
        (n, r) => n + r.head.length + r.pct.length + (r.reset ? r.reset.length + 2 : 0) + (r.pace ? r.pace.text.length + 2 : 0),
        0,
      )
      const extrasLen = extras.reduce((n, x) => n + x.text.length + 2, 0) + (note ? note.length + 2 : 0)
      const fixed = textLen + SEP.length * (rows.length - 1) + extrasLen + 4
      return Math.floor((cols - fixed) / rows.length)
    }
    if (room() < MIN_CELLS) rows = rows.map(r => ({ ...r, pace: null }))
    if (room() < MIN_CELLS) rows = rows.map(r => ({ ...r, reset: '' }))
    if (room() < MIN_CELLS) {
      const usd = extras.findIndex(x => x.text.startsWith('$'))
      if (usd >= 0) extras.splice(usd, 1)
    }
    if (room() < MIN_CELLS && note) note = note.startsWith('as of') ? note.replace('as of ', '') : ''
    const cells = Math.max(MIN_CELLS, Math.min(30, room()))

    return (
      <Box flexDirection="row" width={cols} paddingX={1} justifyContent="space-between" overflow="hidden">
        <Box flexDirection="row">
          {rows.map((r, i) => {
            const filled = r.used === null ? 0 : Math.round((r.used / 100) * cells)
            const nowCell = r.elapsed === null ? -1 : Math.min(cells - 1, Math.floor((r.elapsed / 100) * cells))
            const tone = r.used === null ? C.track : heat(r.used / 100)
            return (
              <Box key={r.key} flexDirection="row">
                {i > 0 ? <Text size="caption">{SEP}</Text> : null}
                <Text size="caption" weight="bold" color={C.blue}>
                  {r.head}
                </Text>
                {Array.from({ length: cells }, (_, c) => {
                  const isOn = c < filled
                  const isNow = c === nowCell
                  // Filled cells take the heat color of their own position; the "now" cell is blue.
                  const color = isNow ? C.blue : isOn ? heat((c + 0.5) / cells) : C.track
                  return (
                    <Text key={`c${c}`} size="caption" tabular color={color} dimColor={!isOn && !isNow}>
                      {isOn || isNow ? ON : OFF}
                    </Text>
                  )
                })}
                <Text color={tone} bold={r.used !== null} dimColor={r.used === null} size="caption" tabular>
                  {r.pct}
                </Text>
                {r.reset ? (
                  <Text dimColor size="caption" tabular>
                    {`  ${r.reset}`}
                  </Text>
                ) : null}
                {r.pace ? (
                  <Text color={r.pace.color} size="caption">
                    {`  ${r.pace.text}`}
                  </Text>
                ) : null}
              </Box>
            )
          })}
        </Box>
        <Box flexDirection="row" gap={2}>
          {note ? (
            <Text key="note" dimColor italic size="caption">
              {note}
            </Text>
          ) : null}
          {extras.map(x => (
            <Text key={x.text} color={x.color} dimColor={x.isDim} size="caption" tabular>
              {x.text}
            </Text>
          ))}
        </Box>
      </Box>
    )
  })
}
