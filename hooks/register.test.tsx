import { expect, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'

const BAND = {
  plugin: 'usage-bar',
  component: 'AbovePrompt',
  props: { hasSurvey: false },
} as const

const SURFACES = ['terminal', 'desktop', 'vscode', 'mobile'] as const
const NOW = Date.parse('2098-12-31T22:00:00Z')

type On = Parameters<TestBody>[1]

// Stands for the engine: a store shared across sessions, a clock, and the session's usage.
function engine(on: On, opts: { store?: Record<string, unknown>; usage?: object; now?: number }) {
  const store: Record<string, unknown> = { ...(opts.store ?? {}) }
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.usage', () => ({
    value: { startedAt: 0, rateLimits: [], ...(opts.usage ?? {}) } as never,
  }))
  on('store.get', (_, e) => ({ value: store[e.key] }))
  on('store.set', (_, e) => {
    store[e.key] = JSON.parse(JSON.stringify(e.value))
    return { value: undefined }
  })
  on('ui.status', () => ({ value: undefined }))
  on('clock.now', () => ({ value: opts.now ?? NOW }))
  on('clock.every', () => ({ deny: 'no timers in this test' }))
  return store
}

const start = ($: Parameters<TestBody>[0]) =>
  $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

test('the band shows the 5-hour and 7-day windows on every surface', async ($, on) => {
  engine(on, {
    usage: {
      context: { window: 200000, percent: 34 } as never,
      cost: { usd: 1.5 },
      rateLimits: [
        { kind: 'five_hour', percentUsed: 42.5, resetsAt: '2099-01-01T00:00:00Z' },
        { kind: 'seven_day', percentUsed: 91 },
      ],
    },
  })
  await start($)

  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...BAND, surface } as never)
    expect((await ui.find({ type: 'Text', text: '5H ' }))?.text).toBe('5H ')
    expect((await ui.find({ type: 'Text', text: / 43%$/ }))?.text).toBe(' 43%')
    expect((await ui.find({ type: 'Text', text: / 91%$/ }))?.text).toBe(' 91%')
    expect((await ui.find({ type: 'Text', text: /↻ 2h 0m/ }))?.text).toMatch(/^  ↻ 2h 0m · /)
    expect((await ui.find({ type: 'Text', text: /plenty left/ }))?.text).toBe('  ● plenty left')
    expect((await ui.find({ type: 'Text', text: /ctx 34%/ }))?.text).toBe('◔ ctx 34%')
    expect((await ui.find({ type: 'Text', text: '$1.50' }))?.text).toBe('$1.50')
    // Fresh figures carry no "as of" note.
    expect(await ui.find({ type: 'Text', text: /as of|waiting/ })).toBeUndefined()
    await ui.unmount()
  }
})

test('a brand-new chat with nothing known draws placeholder meters', async ($, on) => {
  engine(on, {})
  await start($)

  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...BAND, surface } as never)
    expect((await ui.find({ type: 'Text', text: '5H ' }))?.text).toBe('5H ')
    expect((await ui.find({ type: 'Text', text: '7D ' }))?.text).toBe('7D ')
    expect(await ui.findAll({ type: 'Text', text: /^ —$/ })).toHaveLength(2)
    expect((await ui.find({ type: 'Text', text: /ctx/ }))?.text).toBe('◔ ctx —')
    expect((await ui.find({ type: 'Text', text: /waiting/ }))?.text).toBe('waiting for first reply')
    await ui.unmount()
  }
})

test('a band is drawn even before session.start has run', async ($, on) => {
  on('clock.now', () => ({ value: NOW }))
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' } as never)
  expect((await ui.find({ type: 'Text', text: /waiting/ }))?.text).toBe('waiting for first reply')
  await ui.unmount()
})

test('a new chat shows the figures another chat stored, with their age', async ($, on) => {
  engine(on, {
    store: {
      limits: {
        windows: [
          { kind: 'five_hour', percentUsed: 42, resetsAt: '2099-01-01T01:00:00Z' },
          { kind: 'seven_day', percentUsed: 13, resetsAt: '2099-01-05T12:00:00Z' },
        ],
        asOf: NOW - 23 * 60_000,
      },
    },
  })
  await start($)

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' } as never)
  expect((await ui.find({ type: 'Text', text: / 42%$/ }))?.text).toBe(' 42%')
  expect((await ui.find({ type: 'Text', text: / 13%$/ }))?.text).toBe(' 13%')
  expect((await ui.find({ type: 'Text', text: /as of/ }))?.text).toBe('as of 23m ago')
  await ui.unmount()
})

test('stored figures are marked even when only minutes old, until this chat reads its own', async ($, on) => {
  engine(on, {
    store: { limits: { windows: [{ kind: 'five_hour', percentUsed: 5 }], asOf: NOW - 2 * 60_000 } },
  })
  await start($)
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' } as never)
  expect((await ui.find({ type: 'Text', text: /as of/ }))?.text).toBe('as of 2m ago')
  await ui.unmount()
})

test("0.4.0's stored windows are read, marked last known", async ($, on) => {
  engine(on, { store: { lastWindows: [{ kind: 'seven_day', percentUsed: 87 }] } })
  await start($)
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' } as never)
  expect((await ui.find({ type: 'Text', text: / 87%$/ }))?.text).toBe(' 87%')
  expect((await ui.find({ type: 'Text', text: 'last known' }))?.text).toBe('last known')
  await ui.unmount()
})

test('fresh figures replace stored ones and are stored with the time read', async ($, on) => {
  const store = engine(on, {
    store: { limits: { windows: [{ kind: 'five_hour', percentUsed: 10 }], asOf: NOW - 3 * 3600_000 } },
    usage: { rateLimits: [{ kind: 'five_hour', percentUsed: 64, resetsAt: '2099-01-01T01:00:00Z' }] },
  })
  await start($)

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' } as never)
  expect((await ui.find({ type: 'Text', text: / 64%$/ }))?.text).toBe(' 64%')
  expect(await ui.find({ type: 'Text', text: / 10%$/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /as of/ })).toBeUndefined()
  expect(store.limits).toEqual({
    windows: [{ kind: 'five_hour', percentUsed: 64, resetsAt: '2099-01-01T01:00:00Z' }],
    asOf: NOW,
  })
  await ui.unmount()
})

test('figures read 15 minutes ago or more carry an "as of" note', async ($, on) => {
  let now = NOW
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.usage', () => ({ value: { startedAt: 0, rateLimits: [{ kind: 'five_hour', percentUsed: 20 }] } as never }))
  on('store.get', () => ({ value: undefined }))
  on('store.set', () => ({ value: undefined }))
  on('ui.status', () => ({ value: undefined }))
  on('clock.now', () => ({ value: now }))
  on('clock.every', () => ({ deny: 'no timers in this test' }))
  await start($)

  now = NOW + 14 * 60_000
  let ui = await $.ui.mount({ ...BAND, surface: 'terminal' } as never)
  expect(await ui.find({ type: 'Text', text: /as of/ })).toBeUndefined()
  await ui.unmount()

  now = NOW + 3 * 3600_000
  ui = await $.ui.mount({ ...BAND, surface: 'terminal' } as never)
  expect((await ui.find({ type: 'Text', text: /as of/ }))?.text).toBe('as of 3h ago')
  await ui.unmount()
})

test('the band stays while a survey is up', async ($, on) => {
  engine(on, { usage: { rateLimits: [{ kind: 'five_hour', percentUsed: 30 }] } })
  await start($)
  const ui = await $.ui.mount({ ...BAND, props: { hasSurvey: true }, surface: 'terminal' } as never)
  expect((await ui.find({ type: 'Text', text: / 30%$/ }))?.text).toBe(' 30%')
  await ui.unmount()
})

test('the line fits its width, narrow or wide', async ($, on) => {
  engine(on, {
    store: { limits: { windows: [{ kind: 'five_hour', percentUsed: 1 }], asOf: NOW - 3 * 3600_000 } },
    usage: {
      context: { window: 200000, percent: 88 } as never,
      cost: { usd: 12.34 },
      rateLimits: [
        { kind: 'five_hour', percentUsed: 77.5, resetsAt: '2098-12-31T23:30:00Z' },
        { kind: 'seven_day', percentUsed: 64, resetsAt: '2099-01-03T12:00:00Z' },
      ],
    },
  })
  await start($)

  for (const bodyColumns of [60, 80, 120, 200]) {
    for (const surface of SURFACES) {
      const ui = await $.ui.mount({ ...BAND, props: { hasSurvey: false, bodyColumns }, surface } as never)
      const texts = await ui.findAll({ type: 'Text' })
      // paddingX 1 each side, and the gap of 2 between the right-hand items.
      const len = texts.reduce((n, t) => n + (t.text ?? '').length, 0) + 2 + 2 * 2
      expect(len).toBeLessThanOrEqual(bodyColumns)
      await ui.unmount()
    }
  }
})

test('each minute the band redraws and takes newer figures another chat stored', async ($, on) => {
  const periods: number[] = []
  let invalidated = 0
  const store: Record<string, unknown> = {}
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.usage', () => ({ value: { startedAt: 0, rateLimits: [{ kind: 'five_hour', percentUsed: 20 }] } as never }))
  on('store.get', (_, e) => ({ value: store[e.key] }))
  on('store.set', (_, e) => {
    store[e.key] = JSON.parse(JSON.stringify(e.value))
    return { value: undefined }
  })
  on('ui.status', () => ({ value: undefined }))
  on('clock.now', () => ({ value: NOW }))
  on('ui.invalidate', () => {
    invalidated += 1
    return { value: undefined }
  })
  // The first period passes, during which another chat stores newer figures; then the timer stops.
  on('clock.every', (_, e) => {
    periods.push(e.ms)
    if (periods.length > 1) return { deny: 'end of test' }
    store.limits = { windows: [{ kind: 'five_hour', percentUsed: 55 }], asOf: NOW + 60_000 }
    return { value: undefined }
  })
  await start($)
  expect(periods[0]).toBe(60_000)

  let shown: string | undefined
  for (let i = 0; i < 50 && shown === undefined; i++) {
    const ui = await $.ui.mount({ ...BAND, surface: 'terminal' } as never)
    shown = (await ui.find({ type: 'Text', text: / 55%$/ }))?.text
    await ui.unmount()
  }
  expect(shown).toBe(' 55%')
  expect(invalidated).toBeGreaterThan(0)
})

test('a stored window whose reset has passed shows no stale figure', async ($, on) => {
  engine(on, {
    store: {
      limits: {
        windows: [
          { kind: 'five_hour', percentUsed: 92, resetsAt: '2098-12-31T20:00:00Z' },
          { kind: 'seven_day', percentUsed: 40, resetsAt: '2099-01-04T12:00:00Z' },
        ],
        asOf: NOW - 5 * 3600_000,
      },
    },
  })
  await start($)
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' } as never)
  expect(await ui.find({ type: 'Text', text: / 92%$/ })).toBeUndefined()
  expect((await ui.find({ type: 'Text', text: /^ —$/ }))?.text).toBe(' —')
  expect((await ui.find({ type: 'Text', text: /↻ reset$/ }))?.text).toBe('  ↻ reset')
  expect((await ui.find({ type: 'Text', text: / 40%$/ }))?.text).toBe(' 40%')
  expect((await ui.find({ type: 'Text', text: /as of/ }))?.text).toBe('as of 5h ago')
  await ui.unmount()
})
