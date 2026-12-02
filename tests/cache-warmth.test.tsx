import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

const HOUR = 60 * 60_000
const START = 1_700_000_000_000

const PANE = {
  plugin: 'cache-warmth',
  component: 'Pane',
  requestId: 'cache-warmth',
  props: {
    title: 'Cache warmth',
    isFocused: false,
    bodyColumns: 80,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 30 },
    view: {},
  },
} as const

const USAGE = {
  input_tokens: 1200,
  output_tokens: 300,
  cache_read_input_tokens: 48_000,
  cache_creation_input_tokens: 500,
  model: 'claude-opus-5-5',
}

const toasts: string[] = []
// What the mocked session.usage reports as the live context size.
let liveContext = 50_000

function seat(on: On, pings: string[]) {
  // Nothing sits beneath the plugin: each hook here stands for the engine.
  on('command.register', () => ({ value: { command: 'cache-warm' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.toast', (_, e) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('prompt.fill', () => ({ isFilled: true }))
  on('session.compact', () => ({ messages: [{ role: 'user' as const, text: 'summary', toolUses: [] }] }))
  on('session.usage', () => ({
    value: {
      startedAt: START,
      context: { tokens: liveContext, window: 200_000, percent: Math.round(liveContext / 2000) },
      rateLimits: [],
      cost: { usd: 1.25 },
    },
  }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('prompt.submit', (_, e) => {
    pings.push(e.text)
    return { text: e.text }
  })
}

test('the pane counts down the cache and sums a turn, on every surface', async ($, on) => {
  const pings: string[] = []
  const clock = mock.clock(on, { now: START })
  seat(on, pings)

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: false })
  await $.turn.start({ text: 'hello', turnId: 't1' })
  await clock.advance(5_000)
  await $.turn.complete({
    answer: 'hi',
    durationMs: 5_000,
    turnId: 't1',
    reason: 'answer',
    isAborted: false,
    usage: USAGE,
  })
  await clock.advance(1_000)

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect(await ui.find({ type: 'Text', text: 'Warm' })).toBeDefined()
    expect((await ui.find({ type: 'Text', text: /left$/ }))?.text).toBe('59m left')
    expect(await ui.find({ type: 'Text', text: '50k' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: '48k read' })).toBeDefined()
    expect((await ui.find({ type: 'Text', text: /write · .* out$/ }))?.text).toContain('300 out')
    expect(await ui.find({ type: 'Text', text: 'compact not needed' })).toBeUndefined()
    expect(await ui.find({ type: 'Button', key: 'ctx-compact' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: '$1.25' })).toBeDefined()
    await ui.unmount()
  }
  expect(pings).toEqual([])
})

// An hour of clock ticks with the pane mounted redraws it thousands of times.
test('keep-warm pings before the cache goes cold, once per window', { timeoutMs: 20_000 }, async ($, on) => {
  const pings: string[] = []
  const clock = mock.clock(on, { now: START })
  seat(on, pings)

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: false })
  await $.turn.start({ text: 'hello', turnId: 't1' })
  await $.turn.complete({
    answer: 'hi',
    durationMs: 10,
    turnId: 't1',
    reason: 'answer',
    isAborted: false,
    usage: USAGE,
  })

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ type: 'Button', key: 'keep-warm' }))?.text).toContain('OFF')
  await ui.press({ key: 'keep-warm' })
  expect((await ui.find({ type: 'Button', key: 'keep-warm' }))?.text).toContain('ON')

  // Up to 91 seconds before the TTL: no ping yet.
  await clock.advance(HOUR - 91_000)
  expect(pings).toEqual([])
  // Past the 90 second lead: one ping, and only one while the window holds.
  await clock.advance(2_000)
  expect(pings.length).toBe(1)
  expect(pings[0]).toContain('"ok"')
  await clock.advance(30_000)
  expect(pings.length).toBe(1)

  const note = await ui.find({ type: 'Text', text: /pings/ })
  expect(note?.text).toContain('1/100 pings')
  await ui.unmount()
})

test('/cache-warm off switches keep-warm off', async ($, on) => {
  const pings: string[] = []
  mock.clock(on, { now: START })
  seat(on, pings)

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: false })
  const on1 = await $.command.run({ command: 'cache-warm', args: 'on', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } })
  expect(on1.text).toBe('Keep-warm on.')
  const off = await $.command.run({ command: 'keepwarm', args: 'off', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } })
  expect(off.text).toBe('Keep-warm off.')

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Button', key: 'keep-warm' }))?.text).toContain('OFF')
  await ui.unmount()
})

test('/keepwarm 90m runs out on time and pings until then', async ($, on) => {
  const pings: string[] = []
  const clock = mock.clock(on, { now: START })
  seat(on, pings)

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: false })
  await $.turn.start({ text: 'hello', turnId: 't1' })
  await $.turn.complete({ answer: 'hi', durationMs: 10, turnId: 't1', reason: 'answer',
    isAborted: false, usage: USAGE })

  const bad = await $.command.run({ command: 'keepwarm', args: 'soon', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } })
  expect(bad.text).toContain('Could not read')
  const ok = await $.command.run({ command: 'keepwarm', args: '90m', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } })
  expect(ok.text).toContain('Keep-warm on until')

  // 1h TTL, 90s lead: the first ping comes just before the hour.
  await clock.advance(HOUR - 60_000)
  expect(pings.length).toBe(1)
  // 90 minutes in: keep-warm has ended by itself.
  await clock.advance(31 * 60_000)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ type: 'Button', key: 'keep-warm' }))?.text).toContain('OFF')
  await ui.unmount()
  expect(pings.length).toBe(1)
})

test('a cold send is held once with an estimate, then let through', async ($, on) => {
  const pings: string[] = []
  const clock = mock.clock(on, { now: START })
  seat(on, pings)
  const entered = pings

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: false })
  await $.turn.start({ text: 'hello', turnId: 't1' })
  await $.turn.complete({ answer: 'hi', durationMs: 10, turnId: 't1', reason: 'answer',
    isAborted: false, usage: USAGE })

  // Still warm: goes straight through.
  const warm = await $.prompt.submit({ text: 'one', origin: { kind: 'composer' }, wait: false })
  expect(warm.drop).toBeUndefined()

  // Cold: held once, with the estimate. 50k tokens on opus-5-5 at $4/M, 1h cache = 2x.
  await clock.advance(HOUR + 1_000)
  const cold = await $.prompt.submit({ text: 'two', origin: { kind: 'composer' }, wait: false })
  expect(cold.drop).toContain('Message on hold')
  expect(cold.drop).toContain('$0.40')

  for (const surface of ['terminal', 'desktop'] as const) {
    const band = await $.ui.mount({
      plugin: 'cache-warmth',
      component: 'AbovePrompt',
      surface,
      props: {
        hasSurvey: false,
        isCollapsed: false,
        isWorking: false,
        maxRows: 4,
        bodyColumns: 80,
        scroll: { offset: 0, bodyRows: 4 },
        view: {},
      },
    })
    expect((await band.find({ type: 'Text', text: /on hold/ }))?.text).toContain('Your message is on hold')
    expect(await band.find({ type: 'Text', text: 'cold 1s' })).toBeDefined()
    expect((await band.find({ type: 'Text', text: /tokens$/ }))?.text).toBe('50k tokens')
    expect((await band.find({ type: 'Text', text: /“two”/ }))).toBeDefined()
    expect(await band.find({ type: 'Text', text: '3h00m' })).toBeDefined()
    expect(await band.find({ type: 'Text', text: '✓ after paying' })).toBeDefined()
    expect((await band.find({ type: 'Text', text: /×/ }))?.text).toMatch(/^\d+×$/)
    expect(await band.find({ type: 'Button', key: 'pay-and-send' })).toBeDefined()
    expect(await band.find({ type: 'Button', key: 'start-fresh' })).toBeDefined()
    expect(await band.find({ type: 'Button', key: 'show-status' })).toBeDefined()
    await band.unmount()
  }

  // The same text again goes through.
  const again = await $.prompt.submit({ text: 'two', origin: { kind: 'composer' }, wait: false })
  expect(again.drop).toBeUndefined()
  expect(entered.filter(t => t === 'two').length).toBe(1)

  // A plugin's own prompt is never held.
  await clock.advance(HOUR + 1_000)
  const plugin = await $.prompt.submit({ text: 'three', origin: { kind: 'plugin', name: 'x' }, wait: false })
  expect(plugin.drop).toBeUndefined()
})

const BAND = {
  plugin: 'cache-warmth',
  component: 'AbovePrompt',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 30,
    bodyColumns: 100,
    scroll: { offset: 0, bodyRows: 30 },
    view: {},
  },
} as const

async function coldHold($: any, on: On, pings: string[]) {
  const clock = mock.clock(on, { now: START })
  seat(on, pings)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: false })
  await $.turn.start({ text: 'hello', turnId: 't1' })
  await $.turn.complete({ answer: 'hi', durationMs: 10, turnId: 't1', reason: 'answer',
    isAborted: false, usage: USAGE })
  return clock
}

test('the warmth row drains from warm to cooling to cold', async ($, on) => {
  const pings: string[] = []
  const clock = await coldHold($, on, pings)
  await clock.advance(1_000)
  for (const surface of ['terminal', 'desktop'] as const) {
    const band = await $.ui.mount({ ...BAND, surface })
    expect((await band.find({ type: 'Text', text: 'Warm' }))?.text).toBe('Warm')
    expect(await band.find({ type: 'Text', text: 'left' })).toBeDefined()
    expect(await band.find({ type: 'Text', text: '59m' })).toBeDefined()
    expect(await band.find({ type: 'Text', text: '$0.02' })).toBeDefined()
    expect(await band.find({ type: 'Text', text: '●'.repeat(10) })).toBeDefined()
    expect(await band.find({ type: 'Button', key: 'band-keep-warm' })).toBeDefined()
    expect(await band.find({ type: 'Button', key: 'band-details' })).toBeDefined()
    await band.unmount()
  }
  await clock.advance(40 * 60_000)
  let band = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await band.find({ type: 'Text', text: 'Cooling' })).toBeDefined()
  expect(await band.find({ type: 'Text', text: '19m' })).toBeDefined()
  expect(await band.find({ type: 'Text', text: '●'.repeat(4) })).toBeDefined()
  await band.unmount()
  await clock.advance(30 * 60_000)
  band = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await band.find({ type: 'Text', text: 'Cold' })).toBeDefined()
  expect(await band.find({ type: 'Text', text: 'cold for' })).toBeDefined()
  expect(await band.find({ type: 'Text', text: '$0.40' })).toBeDefined()
  expect(await band.find({ type: 'Text', text: '' })).toBeDefined()
  await band.unmount()
})

test('Pay and send sends the held message and turns keep-warm on for 3h', async ($, on) => {
  const pings: string[] = []
  const clock = await coldHold($, on, pings)
  await clock.advance(HOUR + 1_000)
  const cold = await $.prompt.submit({ text: 'recap please', origin: { kind: 'composer' }, wait: false })
  expect(cold.drop).toContain('Message on hold')

  const band = await $.ui.mount({ ...BAND, surface: 'desktop' })
  await band.press({ key: 'pay-and-send' })
  await band.unmount()
  expect(pings.filter(t => t === 'recap please').length).toBe(1)

  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await pane.find({ type: 'Button', key: 'keep-warm' }))?.text).toContain('ON')
  await pane.unmount()
})

test('Start fresh compacts, then asks Claude for a sub-chat with the message', async ($, on) => {
  const pings: string[] = []
  const clock = await coldHold($, on, pings)
  await clock.advance(HOUR + 1_000)
  await $.prompt.submit({ text: 'next step', origin: { kind: 'composer' }, wait: false })

  const band = await $.ui.mount({ ...BAND, surface: 'desktop' })
  await band.press({ key: 'start-fresh' })
  await band.unmount()
  const sent = pings.find(t => t.includes('new sub-chat'))
  expect(sent).toContain('My message: next step')
})

test('/cache-warm preview shows the card, and its buttons send nothing', async ($, on) => {
  const pings: string[] = []
  await coldHold($, on, pings)
  const r = await $.command.run({ command: 'cache-warm', args: 'preview', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } })
  expect(r.text).toContain('preview')
  let band = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await band.find({ type: 'Text', text: 'cold 1h00m' })).toBeDefined()
  await band.press({ key: 'pay-and-send' })
  await band.unmount()
  band = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await band.find({ type: 'Text', text: /on hold/ })).toBeUndefined()
  await band.unmount()
  expect(pings).toEqual([])
})

test('the pane weighs keep-warm against coming back cold, and its buttons set it', async ($, on) => {
  const pings: string[] = []
  await coldHold($, on, pings)
  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  // 50k tokens on opus-5-5: a ping reads at $0.40/M = $0.02; re-caching writes at $8/M = $0.40.
  expect((await pane.find({ type: 'Text', text: /a ping/ }))?.text).toContain('$0.02 a ping, one per 1h')
  expect((await pane.find({ type: 'Text', text: /a ping/ }))?.text).toContain('$0.40')
  expect((await pane.find({ type: 'Text', text: /back within/ }))?.text).toContain('within ~20h.')
  expect((await pane.find({ type: 'Button', key: 'kw-3h' }))?.text).toContain('$0.06')
  // 25% of the window and $0.40 to re-cache: no compact nudge yet.
  expect(await pane.find({ type: 'Button', key: 'compact-now' })).toBeUndefined()
  await pane.press({ key: 'kw-3h' })
  expect((await pane.find({ type: 'Button', key: 'keep-warm' }))?.text).toContain('ON')
  expect(await pane.find({ type: 'Button', key: 'kw-1h' })).toBeUndefined()
  await pane.unmount()
})

test('a big warm chat is nudged to compact now', async ($, on) => {
  const pings: string[] = []
  liveContext = 130_000
  mock.clock(on, { now: START })
  seat(on, pings)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: false })
  await $.turn.start({ text: 'hello', turnId: 't1' })
  await $.turn.complete({ answer: 'hi', durationMs: 10, turnId: 't1', reason: 'answer',
    isAborted: false, usage: { ...USAGE, cache_read_input_tokens: 128_000 } })
  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  // 130k tokens: $1.04 to re-cache, past the $0.50 line.
  // 65% of the window: the quiet hint, not the amber or red one.
  expect(await pane.find({ type: 'Text', text: /Getting big/ })).toBeDefined()
  expect((await pane.find({ type: 'Text', text: /once cold/ }))?.text).toContain('once cold ≈ $1.12')
  await pane.press({ key: 'compact-now' })
  await pane.unmount()
  expect(toasts.some(t => t.includes('Compacting while the cache is warm'))).toBe(true)
  liveContext = 50_000
})

test('five minutes before cold: one toast, and a band row to keep warm or let go', async ($, on) => {
  const pings: string[] = []
  const clock = await coldHold($, on, pings)
  toasts.length = 0
  await clock.advance(HOUR - 4 * 60_000)
  expect(toasts.filter(t => t.includes('Cache cold in')).length).toBe(1)
  await clock.advance(30_000)
  expect(toasts.filter(t => t.includes('Cache cold in')).length).toBe(1)

  let band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await band.find({ type: 'Button', key: 'warn-keep-1h' }))?.text).toContain('$0.02')
  expect(await band.find({ type: 'Text', text: '3:30' })).toBeDefined()
  await band.press({ key: 'warn-let-go' })
  await band.unmount()
  band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await band.find({ type: 'Button', key: 'warn-keep-1h' })).toBeUndefined()
  await band.unmount()
  expect(pings).toEqual([])
})

test('Details opens the figures and choices under the band row, and closes them', async ($, on) => {
  const pings: string[] = []
  await coldHold($, on, pings)
  const band = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await band.find({ type: 'Text', text: /Keeping warm wins/ })).toBeUndefined()
  await band.press({ key: 'band-details' })
  expect((await band.find({ type: 'Button', key: 'band-details' }))?.text).toBe('▲')
  expect((await band.find({ type: 'Text', text: /Keeping warm wins/ }))?.text).toContain('within ~20h.')
  expect(await band.find({ type: 'Button', key: 'kw-3h' })).toBeDefined()
  await band.press({ key: 'band-details' })
  expect(await band.find({ type: 'Text', text: /Keeping warm wins/ })).toBeUndefined()
  await band.unmount()
  expect(pings).toEqual([])
})

test('context is the last request, not the sum of a many-request turn', async ($, on) => {
  const pings: string[] = []
  liveContext = 113_300
  mock.clock(on, { now: START })
  seat(on, pings)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: false })
  await $.turn.start({ text: 'hello', turnId: 't1' })
  // Eight tool calls each re-read ~107k: the turn reports 853k read.
  await $.turn.complete({ answer: 'hi', durationMs: 10, turnId: 't1', reason: 'answer',
    isAborted: false, usage: { ...USAGE, cache_read_input_tokens: 853_000, cache_creation_input_tokens: 65_000 } })
  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await pane.find({ type: 'Text', text: '113k' })).toBeDefined()
  expect(await pane.find({ type: 'Text', text: /922k|919k/ })).toBeUndefined()
  await pane.unmount()
  liveContext = 50_000
})

test('the compact nudge gets louder as the window fills, and stays away below half', async ($, on) => {
  const pings: string[] = []
  liveContext = 60_000
  await coldHold($, on, pings)
  let n = 1
  for (const [ctx, want] of [[60_000, null], [150_000, /Big chat/], [180_000, /Near the limit/]] as const) {
    liveContext = ctx
    n += 1
    await $.turn.start({ text: 'more', turnId: `t${n}` })
    await $.turn.complete({ answer: 'ok', durationMs: 10, turnId: `t${n}`, reason: 'answer',
      isAborted: false, usage: USAGE })
    const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
    if (want === null) expect(await pane.find({ type: 'Button', key: 'compact-now' })).toBeUndefined()
    else expect(await pane.find({ type: 'Text', text: want })).toBeDefined()
    await pane.unmount()
  }
  liveContext = 50_000
})

test('New chat asks Claude, as the person, to open a chat seeded with a summary', async ($, on) => {
  const pings: string[] = []
  await coldHold($, on, pings)
  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await pane.find({ type: 'Button', key: 'ctx-compact' }))?.text).toBe('Compact')
  await pane.press({ key: 'ctx-new-chat' })
  await pane.unmount()
  expect(pings.some(t => t.startsWith('Open a new chat for this work'))).toBe(true)
})

test('the band details read past to future: cache payoff, context, next message, next step', async ($, on) => {
  const pings: string[] = []
  await coldHold($, on, pings)
  const band = await $.ui.mount({ ...BAND, surface: 'desktop' })
  await band.press({ key: 'band-details' })
  // 48k of 49.7k input came from the cache: 96%, saving 48k × $4/M × 0.9 ≈ $0.17.
  expect(await band.find({ type: 'Text', text: '96%' })).toBeDefined()
  expect(await band.find({ type: 'Text', text: '$0.17' })).toBeDefined()
  // Next message: $0.02 warm (a cache read), $0.40 cold (written again).
  expect(await band.find({ type: 'Text', text: '$0.02' })).toBeDefined()
  expect(await band.find({ type: 'Text', text: ' if cold' })).toBeDefined()
  expect(await band.find({ type: 'Text', text: 'Cache paying off?' })).toBeDefined()
  // Raw counts stay out of the band.
  expect(await band.find({ type: 'Text', text: /write · .* out$/ })).toBeUndefined()
  await band.unmount()
})

test('the collapsed row: any figure opens details, the pill toggles keep-warm', async ($, on) => {
  const pings: string[] = []
  await coldHold($, on, pings)
  const band = await $.ui.mount({ ...BAND, surface: 'desktop' })
  await band.press({ key: 'band-seg-context' })
  expect(await band.find({ type: 'Text', text: /Keeping warm wins/ })).toBeDefined()
  await band.press({ key: 'band-seg-state' })
  expect(await band.find({ type: 'Text', text: /Keeping warm wins/ })).toBeUndefined()
  await band.press({ key: 'band-keep-warm' })
  expect(await band.find({ type: 'Text', text: /^✓ Kept warm till / })).toBeDefined()
  expect(await band.find({ type: 'Text', text: /Keeping warm wins/ })).toBeUndefined()
  await band.unmount()
})
