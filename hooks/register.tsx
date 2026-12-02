import { atom, read, update } from 'claude-code'
import type { ElementTable, EngineInterface, Register, RenderChildren } from 'claude-code'

import type { Held, KeepWarm, Stats, Totals } from '../types'

const PANE = 'cache-warmth'
const TITLE = 'Cache warmth'
const COMMAND = 'cache-warm'
const KEEPWARM = 'keepwarm'

// What a keep-warm ping sends. Tiny on purpose: the whole context is read
// from the cache, and the reply is one word.
const PING_TEXT =
  'Keep-warm ping from the cache-warmth mod (automatic, the person is away). ' +
  'Reply with only the word "ok". Use no tools.'

const MINUTE = 60_000
const FIVE_MINUTES = 5 * MINUTE
const ONE_HOUR = 60 * MINUTE
const DEFAULT_KEEPWARM_MS = 6 * ONE_HOUR
// A held prompt is let through when sent again within this long.
const HOLD_WINDOW_MS = 10 * MINUTE

const ZERO: Totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }

const INITIAL_STATS: Stats = {
  lastTouchAt: null,
  contextTokens: 0,
  windowTokens: 0,
  model: '',
  ttlMs: ONE_HOUR,
  ttlSource: 'config',
  turns: 0,
  totals: ZERO,
  lastTurn: null,
  costUsd: null,
  costAtKeepWarmOn: null,
  pings: 0,
  lastPingAt: null,
}

// Change a tag when a value's fields change: it declines what an earlier
// version stored, which outlives a reload.
const stats = atom({ plugin: 'cache-warmth', key: 'stats' } as const, INITIAL_STATS, {
  shape: 'stats-2',
})
const keepWarm = atom(
  { plugin: 'cache-warmth', key: 'keepWarm' } as const,
  { isOn: false, until: null } as KeepWarm,
  { shape: 'keep-warm-2' },
)
const held = atom({ plugin: 'cache-warmth', key: 'held' } as const, null as Held | null, {
  shape: 'held-2',
})
const tick = atom({ plugin: 'cache-warmth', key: 'tick' } as const, 0)
const letGo = atom({ plugin: 'cache-warmth', key: 'letGo' } as const, null as number | null)
const expanded = atom({ plugin: 'cache-warmth', key: 'expanded' } as const, false)

// Input price in USD per million tokens, by model id prefix (first-party list
// price, 2026-11). The cache-write rate is derived from it below.
const INPUT_USD_PER_MILLION: ReadonlyArray<readonly [string, number]> = [
  ['claude-fable-5-2', 8],
  ['claude-mythos-5-2', 8],
  ['claude-fable-5-1', 10],
  ['claude-mythos-5-1', 10],
  ['claude-fable-5', 10],
  ['claude-mythos-5', 10],
  ['claude-opus-5-5', 4],
  ['claude-opus-5', 5],
  ['claude-opus-4-8', 5],
  ['claude-opus-4-7', 5],
  ['claude-opus-4-6', 5],
  ['claude-sonnet-5-5', 2],
  ['claude-sonnet-5', 2],
  ['claude-sonnet-4-6', 3],
  ['claude-haiku-5-5', 0.1],
  ['claude-haiku-4-5', 1],
]
const FALLBACK_INPUT_USD = 10

function inputUsdPerMillion(model: string, override: number): number {
  if (override > 0) return override
  const id = model.toLowerCase()
  for (const [prefix, usd] of INPUT_USD_PER_MILLION) {
    if (id.includes(prefix)) return usd
  }
  return FALLBACK_INPUT_USD
}

/** The cache-write price per million tokens: 1.25x input for a 5m entry, 2x for 1h. */
function writeUsdPerMillion(model: string, ttlMs: number, override: number): number {
  return inputUsdPerMillion(model, override) * (ttlMs >= ONE_HOUR ? 2 : 1.25)
}

/** What re-caching `tokens` would cost. */
function cacheWriteUsd(tokens: number, model: string, ttlMs: number, override: number): number {
  return (tokens / 1_000_000) * writeUsdPerMillion(model, ttlMs, override)
}

/** What reading `tokens` from a warm cache costs: 0.1x input. */
function cacheReadUsd(tokens: number, model: string, override: number): number {
  return (tokens / 1_000_000) * inputUsdPerMillion(model, override) * 0.1
}

// Output tokens a compaction summary is assumed to take, for its estimate.
const SUMMARY_TOKENS = 4_000
// A compaction is suggested once re-caching would cost this much, or the
// context fills this share of the window.
// How full the context window is decides whether compacting is worth
// suggesting, and how loudly: from half full a quiet hint, from 70% amber,
// from 85% red (auto-compact is near). Below half, nothing.
const COMPACT_LEVELS = [0.5, 0.7, 0.85] as const
const RED = '#E24B4A'
// The cold warning shows this long before the cache goes cold (a third of the
// TTL at most, so a 5m cache warns at 1:40).
const WARN_MS = 5 * MINUTE

function warnMs(ttlMs: number): number {
  return Math.min(WARN_MS, ttlMs / 3)
}

/** What keeping warm costs against letting it go cold, for the decision. */
type Outlook = {
  /** One keep-warm ping: the context read from the cache. */
  pingUsd: number
  /** Bringing the chat back once it went cold: the context written again. */
  recacheUsd: number
  /** Keep-warm costs less than one re-cache when you are back within this long. */
  breakEvenMs: number
  /** Compacting now, while warm: a cache read plus the summary's output. */
  compactWarmUsd: number
  /** The same compaction once cold: a cache write plus the summary's output. */
  compactColdUsd: number
}

function outlook(s: Stats, override: number): Outlook {
  const pingUsd = cacheReadUsd(s.contextTokens, s.model, override)
  const recacheUsd = cacheWriteUsd(s.contextTokens, s.model, s.ttlMs, override)
  const summaryUsd = (SUMMARY_TOKENS / 1_000_000) * inputUsdPerMillion(s.model, override) * 5
  return {
    pingUsd,
    recacheUsd,
    breakEvenMs: pingUsd > 0 ? (recacheUsd / pingUsd) * s.ttlMs : Infinity,
    compactWarmUsd: pingUsd + summaryUsd,
    compactColdUsd: recacheUsd + summaryUsd,
  }
}

/** Keep-warm for `ms` costs one ping per TTL. */
function keepWarmUsd(o: Outlook, s: Stats, ms: number): number {
  return Math.ceil(ms / s.ttlMs) * o.pingUsd
}

type CompactLevel = 0 | 1 | 2 | 3

function compactLevel(share: number): CompactLevel {
  return share >= COMPACT_LEVELS[2] ? 3 : share >= COMPACT_LEVELS[1] ? 2 : share >= COMPACT_LEVELS[0] ? 1 : 0
}

/** The colour for a level: grey, pale amber, amber, red. */
// The ring's colour moves smoothly with how full the window is: green while
// there is plenty of room, through pale amber at half full and amber at 70%,
// to red from 85%, where auto-compact is near.
const RING_STOPS: readonly (readonly [number, string])[] = [
  [0, '#97C459'],
  [0.5, '#FAC775'],
  [0.7, '#EF9F27'],
  [0.85, '#E24B4A'],
]

function ringColor(share: number): string {
  const f = Math.min(1, Math.max(0, share))
  const hex = (c: string) => [1, 3, 5].map(i => parseInt(c.slice(i, i + 2), 16))
  for (let i = 1; i < RING_STOPS.length; i++) {
    const [b, cb] = RING_STOPS[i]!
    const [a, ca] = RING_STOPS[i - 1]!
    if (f <= b) {
      const t = (f - a) / (b - a)
      const x = hex(ca)
      const y = hex(cb)
      return `#${x.map((v, j) => Math.round(v + (y[j]! - v) * t).toString(16).padStart(2, '0')).join('')}`
    }
  }
  return RING_STOPS[RING_STOPS.length - 1]![1]
}

function levelColor(level: CompactLevel): string {
  return level === 3 ? RED : level === 2 ? AMBER : level === 1 ? PALE : '#888780'
}

async function compactNow($: EngineInterface): Promise<void> {
  $.ui.toast('Compacting while the cache is warm')
  const done = await $.session.compact({}).catch((err: unknown) => ({ skip: String(err) }))
  if ('skip' in done && done.skip !== undefined) $.ui.toast(`Compact did not run: ${done.skip}`)
}

// The warmth mark: an icon, a status word and ten dots. A flame while the
// cache is warm (paler as it cools), a snowflake once cold; the dots go out
// one by one as the TTL runs down, and cold has no colour at all. The icons
// are SVG on desktop; the terminal draws a glyph in their place.
const DOTS = 10
const AMBER = '#EF9F27'
const PALE = '#FAC775'
const GREY = '#8A8A86'

const FLAME =
  'M12 10.941c2.333 -3.308 .167 -7.823 -1 -8.941c0 3.395 -2.235 5.299 -3.667 6.706c-1.43 1.408 -2.333 3.621 ' +
  '-2.333 5.588c0 3.704 3.134 6.706 7 6.706s7 -3.002 7 -6.706c0 -1.712 -1.232 -4.403 -2.333 -5.588c-2.084 ' +
  '3.353 -3.257 3.353 -4.667 2.235'

/** Six arms from the centre, each with a V near its tip. */
function snowPath(): string {
  const parts: string[] = []
  for (let i = 0; i < 6; i++) {
    const a = (i * Math.PI) / 3 - Math.PI / 2
    const dx = Math.cos(a)
    const dy = Math.sin(a)
    const at = (r: number, side: number) =>
      `${(12 + r * dx - side * 2.2 * dy).toFixed(2)} ${(12 + r * dy + side * 2.2 * dx).toFixed(2)}`
    parts.push(`M12 12L${at(9, 0)}`, `M${at(8.6, 1)}L${at(6.4, 0)}L${at(8.6, -1)}`)
  }
  return parts.join('')
}
const SNOW = snowPath()

function svgIcon(path: string, color: string): string {
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" ` +
    `stroke="${color}" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="${path}"/></svg>`
  )
}

/**
 * The band's icon, moved right inside its box: 5 units of room added on the
 * left, and the empty margin on the right trimmed (the drawing ends by x≈21.4
 * of 24), so it sits further from the band's edge and nearer the word. Draw
 * it at width 18 for the 16px height to keep the scale.
 */
function shiftedIcon(svg: string): string {
  return svg.replace('width="24" height="24" viewBox="0 0 24 24"', 'width="27" height="24" viewBox="-5 0 27 24"')
}

type Warmth = { word: string; isCold: boolean; color: string; glyph: string; svg: string }

function warmthState(left: number | null, ttlMs: number): Warmth {
  if (left === null || left <= 0) {
    return { word: left === null ? 'No request yet' : 'Cold', isCold: true, color: GREY, glyph: '✻', svg: svgIcon(SNOW, GREY) }
  }
  const usedShare = 1 - left / ttlMs
  if (usedShare < 0.5 && left > warnMs(ttlMs)) {
    return { word: 'Warm', isCold: false, color: AMBER, glyph: '●', svg: svgIcon(FLAME, AMBER) }
  }
  return { word: 'Cooling', isCold: false, color: PALE, glyph: '◐', svg: svgIcon(FLAME, PALE) }
}

/** How many of the DOTS are still lit: the share of the TTL left. */
function dotsLit(left: number | null, ttlMs: number): number {
  if (left === null || left <= 0 || ttlMs <= 0) return 0
  return Math.min(DOTS, Math.max(1, Math.ceil((left / ttlMs) * DOTS)))
}

/** `6h38m`, `14m`, `45s`: how long, as a person says it. */
function span(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  if (h > 0) return `${h}h${String(m).padStart(2, '0')}m`
  if (m > 0) return `${m}m`
  return `${total}s`
}

function quote(text: string): string {
  const one = text.replace(/\s+/g, ' ').trim()
  return one.length > 140 ? `${one.slice(0, 139)}…` : one
}

function ttlOf(value: unknown): number {
  return value === '5m' ? FIVE_MINUTES : ONE_HOUR
}

/** `90m`, `2h`, `1h30m`, `45` (minutes); null when unreadable. */
function parseDuration(text: string): number | null {
  const s = text.trim().toLowerCase()
  if (s === '') return DEFAULT_KEEPWARM_MS
  if (/^\d+$/.test(s)) return Number(s) * MINUTE
  const m = /^(?:(\d+)h)?(?:(\d+)m)?$/.exec(s)
  if (!m || (m[1] === undefined && m[2] === undefined)) return null
  return Number(m[1] ?? 0) * ONE_HOUR + Number(m[2] ?? 0) * MINUTE
}

function remainingMs(s: Stats, now: number): number | null {
  return s.lastTouchAt === null ? null : s.lastTouchAt + s.ttlMs - now
}

function clock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const sec = total % 60
  const mm = h > 0 ? String(m).padStart(2, '0') : String(m)
  return `${h > 0 ? `${h}:` : ''}${mm}:${String(sec).padStart(2, '0')}`
}

function tokens(n: number): string {
  if (n >= 1_000_000) return `${+(n / 1_000_000).toFixed(2)}M`
  if (n >= 10_000) return `${(n / 1000).toFixed(0)}k`
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`
  return String(n)
}

function usd(n: number | null): string {
  return n === null ? 'n/a' : `$${n.toFixed(2)}`
}

function ttlLabel(ms: number): string {
  return ms === FIVE_MINUTES ? '5m' : ms === ONE_HOUR ? '1h' : clock(ms)
}

function hhmm(ms: number): string {
  const d = new Date(ms)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

function warmth(s: Stats, now: number): { isWarm: boolean; line: string } {
  const left = remainingMs(s, now)
  if (left === null) return { isWarm: false, line: 'No request yet' }
  if (left > 0) return { isWarm: true, line: `Warm · cold in ${clock(left)}` }
  return { isWarm: false, line: `Cold · for ${clock(-left)}` }
}

type Limits = { leadMs: number; maxPings: number; priceOverride: number; payKeepWarmMs: number }

// What "Start fresh" asks Claude once the chat is compacted: the person's own
// choice on the card, so it is sent as their words.
const COMPACT_FOR_HANDOFF =
  'Summarise for handing this work to a new sub-chat: the goal, decisions made, ' +
  'open threads, and the files or pages involved.'

function freshPrompt(text: string): string {
  return (
    'Start a new sub-chat for this work (fresh context, with the summary above as its brief) ' +
    'and give it my message below as its first task. Do nothing else here.\n\n' +
    `My message: ${text}`
  )
}

// The module's own: they start over on a reload, which is fine, a turn running
// across a reload just gets one extra guard tick.
let isTurnRunning = false
let isPinging = false
// The lastTouchAt the cold warning was last toasted for, so it toasts once.
let warnedFor: number | null = null

async function setKeepWarm(
  $: EngineInterface,
  isOn: boolean,
  limits: Limits,
  forMs: number = DEFAULT_KEEPWARM_MS,
): Promise<string> {
  const now = await $.clock.now()
  const s = await read($, stats)
  const until = isOn ? now + forMs : null
  await update($, keepWarm, () => ({ isOn, until }))
  await update($, stats, cur => ({
    ...cur,
    pings: isOn ? 0 : cur.pings,
    costAtKeepWarmOn: isOn ? s.costUsd : null,
  }))
  const line = isOn
    ? `Keep-warm on until ${hhmm(until ?? now)}: pings Claude ${Math.round(limits.leadMs / 1000)}s before the cache goes cold`
    : 'Keep-warm off'
  $.ui.toast(line)

  return line
}

// The card's buttons. Each clears the hold first, so the card goes away at once.
async function closePreview($: EngineInterface, hold: Held): Promise<boolean> {
  if (hold.isPreview !== true) return false
  await update($, held, () => null)
  $.ui.toast('Preview closed: nothing was sent')
  return true
}

async function payAndSend($: EngineInterface, hold: Held, limits: Limits): Promise<void> {
  if (await closePreview($, hold)) return
  await update($, held, () => null)
  await $.prompt.fill({ text: '' }).catch(() => undefined)
  await setKeepWarm($, true, limits, limits.payKeepWarmMs)
  await $.prompt.submit({ text: hold.text, asUser: true })
}

async function startFresh($: EngineInterface, hold: Held): Promise<void> {
  if (await closePreview($, hold)) return
  await update($, held, () => null)
  await $.prompt.fill({ text: '' }).catch(() => undefined)
  $.ui.toast('Compacting this chat, then asking Claude for a fresh sub-chat')
  const done = await $.session
    .compact({ instructions: COMPACT_FOR_HANDOFF })
    .catch((err: unknown) => ({ skip: String(err) }))
  if ('skip' in done && done.skip !== undefined) {
    $.ui.toast(`Compact did not run (${done.skip}); your message is back in the box`)
    await $.prompt.fill({ text: hold.text }).catch(() => undefined)
    return
  }
  await $.prompt.submit({ text: freshPrompt(hold.text), asUser: true })
}

// "New chat": a mod cannot open a desktop chat itself, so it asks Claude, as
// the person's own words, to open one seeded with a summary of this chat.
const NEW_CHAT_PROMPT = [
  'Open a new chat for this work, seeded with a handoff that covers:',
  '- The goal: what we are trying to achieve',
  '- Decisions made so far, and why',
  '- Where it stands: what is done and checked, what is not',
  '- Open threads and the next step',
  '- The files, pages and commands involved',
  'Keep this chat as it is.',
].join('\n')

async function newChat($: EngineInterface): Promise<void> {
  $.ui.toast('Asking Claude to open a new chat with a summary of this one')
  await $.prompt.submit({ text: NEW_CHAT_PROMPT, asUser: true })
}

async function onTick($: EngineInterface, limits: Limits): Promise<void> {
  const now = await $.clock.now()
  await update($, tick, () => now)
  const s = await read($, stats)
  const k = await read($, keepWarm)
  const { line } = warmth(s, now)
  $.ui.status(`${line}${k.isOn ? ' · keep-warm' : ''}`)

  const left0 = remainingMs(s, now)
  if (
    !k.isOn &&
    left0 !== null &&
    left0 > 0 &&
    left0 <= warnMs(s.ttlMs) &&
    warnedFor !== s.lastTouchAt &&
    (await read($, letGo)) !== s.lastTouchAt
  ) {
    warnedFor = s.lastTouchAt
    $.ui.toast(`Cache cold in ${clock(left0)}: keep it warm or let it go, above the prompt box`, {
      timeoutMs: 15_000,
    })
  }

  if (!k.isOn) return
  if (k.until !== null && now >= k.until) {
    await setKeepWarm($, false, limits)
    $.ui.toast('Keep-warm ended: its time ran out')
    return
  }
  if (isTurnRunning || isPinging || s.lastTouchAt === null) return
  const left = remainingMs(s, now) ?? 0
  if (left > limits.leadMs) return
  if (s.pings >= limits.maxPings) {
    await setKeepWarm($, false, limits)
    $.ui.toast(`Keep-warm off: ${limits.maxPings} pings reached`)
    return
  }
  // One ping until it has produced a turn (lastTouchAt moves past it); if it
  // never does (a dialog holds the session), try again one TTL later.
  if (
    s.lastPingAt !== null &&
    (s.lastTouchAt ?? 0) <= s.lastPingAt &&
    now - s.lastPingAt < s.ttlMs
  ) {
    return
  }

  isPinging = true
  try {
    await update($, stats, cur => ({ ...cur, pings: cur.pings + 1, lastPingAt: now }))
    await $.prompt.submit({ text: PING_TEXT })
  } finally {
    isPinging = false
  }
}

// Pieces the band and the pane both draw, built from the surface's own
// elements so each surface gets its native look.

/** Icon, status word and the ten dots. */
function warmthMark(els: ElementTable, w: Warmth, lit: number, size?: 'heading') {
  const { Box, Text } = els
  const Svg = 'Svg' in els ? els.Svg : null
  const px = size === 'heading' ? 20 : 16
  return (
    <Box gap={1} alignItems="center">
      {Svg !== null ? (
        <Svg source={w.svg} alt={w.word} width={px} height={px} />
      ) : (
        <Text color={w.color} size={size}>
          {w.glyph}
        </Text>
      )}
      {w.isCold ? (
        <Text dimColor weight="semibold" size={size}>
          {w.word}
        </Text>
      ) : (
        <Text color={AMBER} weight="semibold" size={size}>
          {w.word}
        </Text>
      )}
      <Text size={size}>
        <Text color={w.color}>{'●'.repeat(lit)}</Text>
        <Text color="subtle">{'●'.repeat(DOTS - lit)}</Text>
      </Text>
    </Box>
  )
}

/** A small grey section label. */
function label(els: ElementTable, text: string) {
  const { Text } = els
  return (
    <Text dimColor size="caption">
      {text}
    </Text>
  )
}

/**
 * A ring that fills with the share of the context window in use, its colour
 * moving from green through amber to red as it fills (ringColor).
 */
function ringSvg(share: number): string {
  const r = 16
  const c = 2 * Math.PI * r
  const f = Math.min(1, Math.max(0, share))
  const color = ringColor(f)
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40" viewBox="0 0 40 40">` +
    `<circle cx="20" cy="20" r="${r}" fill="none" stroke="#888780" stroke-opacity="0.25" stroke-width="5"/>` +
    `<circle cx="20" cy="20" r="${r}" fill="none" stroke="${color}" stroke-width="5" stroke-linecap="round" ` +
    `stroke-dasharray="${(f * c).toFixed(2)} ${c.toFixed(2)}" transform="rotate(-90 20 20)"/></svg>`
  )
}

/** The ring on desktop; a quarter-step glyph in the terminal. */
function ring(els: ElementTable, share: number) {
  const { Text } = els
  if ('Svg' in els) {
    return <els.Svg source={ringSvg(share)} alt={`${Math.round(share * 100)}% of the context window`} width={40} height={40} />
  }
  const glyph = share >= 0.875 ? '●' : share >= 0.625 ? '◕' : share >= 0.375 ? '◑' : share >= 0.125 ? '◔' : '○'
  return <Text color={ringColor(share)}>{glyph}</Text>
}

/**
 * One section of the details: a quiet rounded tile with a short medium-weight
 * title (the question it answers, or its name), then its content. The glyph
 * argument is kept for callers but no longer drawn.
 */
function tile(
  els: ElementTable,
  glyph: string,
  title: string,
  body: RenderChildren,
  grow = 1,
  question?: string,
) {
  const { Box, Text } = els
  // Tiles share their row by weight and shrink to fit it, their text
  // wrapping inside them; they never wrap onto a new line on their own.
  // details() picks a row, a 2×2 grid or a stack for the space there is.
  return (
    <Box
      flexDirection="column"
      gap={1}
      borderStyle="round"
      borderColor="subtle"
      paddingX={2}
      paddingY={1}
      flexGrow={grow}
      flexShrink={1}
      minWidth={0}
    >
      {/* The question is the title where there is one: what the tile answers. */}
      <Text weight="medium" size="footnote">
        {question ?? title}
      </Text>
      <Box flexDirection="column" flexGrow={1}>
        {body}
      </Box>
    </Box>
  )
}

/** One figure: a small label, a big number, a short note. */
function stat(els: ElementTable, name: string, value: string, note: string, color?: string, mark?: string) {
  const { Box, Text } = els
  return (
    <Box flexDirection="column">
      {label(els, name)}
      <Box gap={1} alignItems="flex-end">
        {color === undefined ? (
          <Text weight="semibold" size="title" tabular>
            {value}
          </Text>
        ) : (
          <Text color={color} weight="semibold" size="title" tabular>
            {value}
          </Text>
        )}
        {mark !== undefined ? <Text color="subtle">{mark}</Text> : null}
      </Box>
      <Text dimColor size="footnote">
        {note}
      </Text>
    </Box>
  )
}

/**
 * The details, as titled tiles: context (a ring for how full the window
 * is), cost (what coming back cold would cost, then the session so far) and
 * the next step with priced keep-warm choices. Token counts sit under the
 * tiles as a quiet footer, and the compact nudge at the very bottom.
 * The tiles sit in one row where there is room and wrap where there is not.
 */
function details(
  els: ElementTable,
  $: EngineInterface,
  s: Stats,
  k: KeepWarm,
  now: number,
  limits: Limits,
  layout: 'row' | 'grid' | 'stack' = 'stack',
) {
  const { Box, Button, Text } = els
  const left = remainingMs(s, now)
  const isWarm = left !== null && left > 0
  const share = s.windowTokens > 0 ? s.contextTokens / s.windowTokens : 0
  const level = compactLevel(share)
  const tone = levelColor(level)
  const last = s.lastTurn
  const o = outlook(s, limits.priceOverride)
  const within = Number.isFinite(o.breakEvenMs)
    ? `Keeping warm wins if you're back within ~${o.breakEvenMs >= 2 * ONE_HOUR ? `${Math.round(o.breakEvenMs / ONE_HOUR)}h` : span(o.breakEvenMs)}.`
    : 'Keeping warm costs nothing measurable here.'

  const context = tile(
    els,
    '◔',
    'context',
    <Box flexDirection="column" gap={1} flexGrow={1} justifyContent="space-between">
      <Box gap={2} alignItems="center">
        {ring(els, share)}
        <Box flexDirection="column">
          <Text weight="semibold" size="title" tabular>
            {s.contextTokens > 0 ? tokens(s.contextTokens) : '—'}
          </Text>
          <Text dimColor size="footnote" tabular>
            {s.windowTokens > 0 ? `${Math.round(share * 100)}% of ${tokens(s.windowTokens)}` : 'next request'}
          </Text>
        </Box>
      </Box>
      {s.contextTokens > 0 && (
        <Box gap={1} flexShrink={0}>
          <Button
            key="ctx-compact"
            onPress={() => {
              void compactNow($)
            }}
          >
            Compact
          </Button>
          <Button
            key="ctx-new-chat"
            onPress={() => {
              void newChat($)
            }}
          >
            New chat
          </Button>
        </Box>
      )}
    </Box>,
    1,
    'How full is this chat?',
  )

  // What the next message costs: a cache read while warm, the whole context
  // written again once cold. The gap between the two is why keep-warm exists.
  const warmNextUsd = cacheReadUsd(s.contextTokens, s.model, limits.priceOverride)
  const nextMessage = tile(
    els,
    '$',
    'next message',
    <Box flexDirection="column" flexGrow={1} justifyContent="space-between" gap={1}>
      <Box gap={1} alignItems="flex-end">
        <Text weight="semibold" size="title" tabular>
          {s.contextTokens > 0 ? usd(warmNextUsd) : '—'}
        </Text>
        <Text dimColor size="footnote">
          warm
        </Text>
      </Box>
      <Box flexDirection="column">
        <Text size="footnote" tabular>
          <Text weight="medium">{s.contextTokens > 0 ? usd(o.recacheUsd) : '—'}</Text>
          <Text dimColor> if cold</Text>
        </Text>
        {s.costUsd !== null && (
          <Text dimColor size="footnote" tabular>
            {usd(s.costUsd)} spent
          </Text>
        )}
      </Box>
    </Box>,
    1,
    'Next message cost?',
  )

  const nextStep =
    s.contextTokens > 0 && s.lastTouchAt !== null
      ? tile(
          els,
          '→',
          'next step',
          <Box flexDirection="column" gap={1} flexGrow={1} justifyContent="space-between">
            <Box flexDirection="column">
              <Text weight="medium">{within}</Text>
              <Text dimColor size="footnote">
                ↻ {usd(o.pingUsd)} a ping, one per {ttlLabel(s.ttlMs)} · back cold {usd(o.recacheUsd)}
              </Text>
            </Box>
            {k.isOn ? (
              <Text color={AMBER} size="footnote">
                ✓ Keep-warm is on{k.until === null ? '' : ` until ${hhmm(k.until)}`}
              </Text>
            ) : (
              <Box gap={1} flexWrap="wrap">
                <Button
                  key="kw-1h"
                  onPress={() => {
                    void setKeepWarm($, true, limits, ONE_HOUR)
                  }}
                >
                  1h · {usd(keepWarmUsd(o, s, ONE_HOUR))}
                </Button>
                <Button
                  key="kw-3h"
                  onPress={() => {
                    void setKeepWarm($, true, limits, 3 * ONE_HOUR)
                  }}
                >
                  3h · {usd(keepWarmUsd(o, s, 3 * ONE_HOUR))}
                </Button>
                <Button
                  key="kw-6h"
                  onPress={() => {
                    void setKeepWarm($, true, limits, 6 * ONE_HOUR)
                  }}
                >
                  6h · {usd(keepWarmUsd(o, s, 6 * ONE_HOUR))}
                </Button>
              </Box>
            )}
          </Box>,
          1.5,
          'Should I keep it warm?',
        )
      : null

  // Is caching paying off: the share of input served from the cache this
  // session, and what that saved against paying full input price for it.
  const inPrice = inputUsdPerMillion(s.model, limits.priceOverride)
  const savedUsd = (read: number) => (read / 1_000_000) * inPrice * 0.9
  const allIn = s.totals.cacheRead + s.totals.cacheWrite + s.totals.input
  const hit = allIn > 0 ? Math.floor((s.totals.cacheRead / allIn) * 100) : null
  const cache = tile(
    els,
    '≡',
    'cache',
    <Box flexDirection="column" flexGrow={1} justifyContent="space-between" gap={1}>
      <Box gap={1} alignItems="flex-end">
        <Text weight="semibold" size="title" tabular>
          {hit === null ? '—' : `${hit}%`}
        </Text>
        <Text dimColor size="footnote">
          from cache
        </Text>
      </Box>
      <Box flexDirection="column">
        {last !== null && (
          <Text size="footnote" tabular>
            <Text weight="medium">{usd(savedUsd(last.cacheRead))}</Text>
            <Text dimColor> saved this turn</Text>
          </Text>
        )}
        <Text dimColor size="footnote" tabular>
          {usd(savedUsd(s.totals.cacheRead))} this session
        </Text>
      </Box>
    </Box>,
    1,
    'Cache paying off?',
  )

  // The raw token counts, for the pane only: the band shows what they mean.
  const block = (name: string, read: number, write: number, fresh: number, out: number) => (
    <Box flexDirection="column">
      <Text dimColor size="caption">
        {name}
      </Text>
      <Text size="footnote" tabular>
        {tokens(read)} read · {tokens(write)} write · {tokens(fresh)} in · {tokens(out)} out
      </Text>
    </Box>
  )
  const raw = (
    <Box flexDirection="column" gap={1} paddingX={2}>
      {last !== null && block(`last turn · ${clock(last.ms)}`, last.cacheRead, last.cacheWrite, last.input, last.output)}
      {block('session', s.totals.cacheRead, s.totals.cacheWrite, s.totals.input, s.totals.output)}
    </Box>
  )

  // The compact nudge: only from half full, one line, coloured by how full
  // the window is. Warm only, since that is when compacting is cheap.
  const say =
    level === 3
      ? 'Near the limit: compact now'
      : level === 2
        ? "Big chat: compact while it's warm"
        : 'Getting big: compacting now is cheaper than later'
  const nudge = isWarm && s.lastTouchAt !== null && level > 0 && (
    <Box
      justifyContent="space-between"
      alignItems="center"
      flexWrap="wrap"
      columnGap={2}
      borderStyle="round"
      borderColor={tone}
      paddingX={2}
    >
      <Text>
        <Text color={tone} weight="medium">
          ◆ {say}
        </Text>
        <Text dimColor size="footnote" tabular>
          {'  '}
          {Math.round(share * 100)}% full · now ≈ {usd(o.compactWarmUsd)} · once cold ≈ {usd(o.compactColdUsd)}
        </Text>
      </Text>
      <Button
        key="compact-now"
        variant={level === 3 ? 'primary' : undefined}
        plain={level === 1 ? true : undefined}
        onPress={() => {
          void compactNow($)
        }}
      >
        Compact
      </Button>
    </Box>
  )

  return (
    <Box flexDirection="column" gap={1}>
      {layout === 'row' ? (
        <Box gap={1} alignItems="stretch">
          {cache}
          {context}
          {nextMessage}
          {nextStep}
        </Box>
      ) : layout === 'grid' ? (
        <Box flexDirection="column" gap={1}>
          <Box gap={1} alignItems="stretch">
            {cache}
            {context}
          </Box>
          <Box gap={1} alignItems="stretch">
            {nextMessage}
            {nextStep}
          </Box>
        </Box>
      ) : (
        <Box flexDirection="column" gap={1}>
          {cache}
          {context}
          {nextMessage}
          {nextStep}
          {raw}
        </Box>
      )}
      {nudge}
    </Box>
  )
}

export const register: Register = (on, options) => {
  const configuredTtl = ttlOf(options.ttl)
  const limits: Limits = {
    leadMs: Math.max(10, Number(options.pingLeadSeconds) || 90) * 1000,
    maxPings: Math.max(1, Number(options.maxPings) || 100),
    priceOverride: Number(options.inputUsdPerMillion) || 0,
    payKeepWarmMs: Math.max(0.25, Number(options.payKeepWarmHours) || 3) * ONE_HOUR,
  }
  const isGateOn = options.holdColdSend !== false

  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: COMMAND,
      description: 'Open the cache-warmth pane; "on", "off" or "toggle" sets keep-warm; "preview" shows the cache tax card',
    })
    await $.command.register({
      name: KEEPWARM,
      description: 'Keep the prompt cache warm while away: /keepwarm (6h), /keepwarm 90m, /keepwarm off',
    })
    const model = await $.session.model()
    await update($, stats, cur => ({
      ...cur,
      model: model || cur.model,
      ttlMs: cur.ttlSource === 'switch' ? cur.ttlMs : configuredTtl,
    }))
    await update($, held, () => null)
    void $.ui.open({ id: PANE, title: TITLE })
    $.clock.every(1000, () => {
      void onTick($, limits)
    })

    return next(e)
  })

  on('command.run', { command: COMMAND }, async ($, e) => {
    const arg = e.args.trim().toLowerCase()
    if (arg === 'on' || arg === 'off' || arg === 'toggle') {
      const cur = (await read($, keepWarm)).isOn
      const isOn = arg === 'toggle' ? !cur : arg === 'on'
      await setKeepWarm($, isOn, limits)
      return { text: `Keep-warm ${isOn ? 'on' : 'off'}.` }
    }
    if (arg === 'preview') {
      // The cache tax card as it would look if the cache went cold an hour ago.
      const now = await $.clock.now()
      const s = await read($, stats)
      const n = s.contextTokens || 50_000
      await update($, held, () => ({
        text: 'Where were we? Give me a 2 line recap. (preview: nothing will be sent)',
        heldAt: now,
        coldForMs: ONE_HOUR,
        tokens: n,
        estimateUsd: cacheWriteUsd(n, s.model, s.ttlMs, limits.priceOverride),
        writeUsdPerMillion: writeUsdPerMillion(s.model, s.ttlMs, limits.priceOverride),
        warmUsd: cacheReadUsd(n, s.model, limits.priceOverride),
        isPreview: true,
      }))
      return { text: 'Cache tax card preview shown above the prompt box. Its buttons only close it.' }
    }
    await $.ui.open({ id: PANE, title: TITLE, focus: true })

    return { text: `${TITLE} pane opened. /${KEEPWARM} [90m|off] sets keep-warm; /${COMMAND} preview shows the cache tax card.` }
  }).catch(() => ({ text: 'cache-warm: something failed, see the debug log.' }))

  on('command.run', { command: KEEPWARM }, async ($, e) => {
    const arg = e.args.trim().toLowerCase()
    if (arg === 'off') {
      await setKeepWarm($, false, limits)
      return { text: 'Keep-warm off.' }
    }
    const forMs = parseDuration(arg)
    if (forMs === null || forMs <= 0) {
      return { text: `Could not read "${e.args.trim()}". Use /${KEEPWARM}, /${KEEPWARM} 90m, /${KEEPWARM} 2h or /${KEEPWARM} off.` }
    }
    const line = await setKeepWarm($, true, limits, forMs)

    return { text: `${line}.` }
  }).catch(() => ({ text: 'keepwarm: something failed, see the debug log.' }))

  // Hold a cold send once: the person sees what re-caching costs, then sends
  // again (Enter, or the band's button) to go ahead.
  on('prompt.submit', async ($, e, next) => {
    const isPerson = e.origin.kind === 'composer' || e.origin.kind === 'bridge'
    if (!isGateOn || !isPerson || e.command !== undefined || e.isMeta || e.text.trim() === '') {
      return next(e)
    }
    const now = await $.clock.now()
    const prior = await read($, held)
    if (prior !== null && prior.text === e.text && now - prior.heldAt < HOLD_WINDOW_MS) {
      await update($, held, () => null)
      return next(e)
    }
    const s = await read($, stats)
    const left = remainingMs(s, now)
    if (left === null || left > 0 || s.contextTokens === 0) return next(e)

    const hold: Held = {
      text: e.text,
      heldAt: now,
      coldForMs: -left,
      tokens: s.contextTokens,
      estimateUsd: cacheWriteUsd(s.contextTokens, s.model, s.ttlMs, limits.priceOverride),
      writeUsdPerMillion: writeUsdPerMillion(s.model, s.ttlMs, limits.priceOverride),
      warmUsd: cacheReadUsd(s.contextTokens, s.model, limits.priceOverride),
    }
    await update($, held, () => hold)
    const box = await $.prompt.fill({ text: e.text }).catch(() => ({ isFilled: false }))

    return {
      drop:
        `Message on hold: cache cold for ${span(hold.coldForMs)}. Re-sending ~${tokens(hold.tokens)} tokens costs about ${usd(hold.estimateUsd)} (a warm turn: ${usd(hold.warmUsd)}). ` +
        `Choose on the card above the prompt box, or ${box.isFilled ? 'press Enter again' : 'send the same text again'} to send anyway.`,
    }
  }).catch(($, e, next) => next(e))

  on('turn.start', async ($, e, next) => {
    if (e.agentId !== undefined) return next(e)
    isTurnRunning = true
    const now = await $.clock.now()
    await update($, stats, cur => ({ ...cur, lastTouchAt: now }))
    await update($, held, () => null)

    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    if (e.agentId !== undefined) return next(e)
    isTurnRunning = false
    const now = await $.clock.now()
    const u = e.usage
    const usage = await $.session.usage()
    await update($, stats, cur => {
      const turn = u
        ? {
            input: u.input_tokens,
            output: u.output_tokens,
            cacheRead: u.cache_read_input_tokens,
            cacheWrite: u.cache_creation_input_tokens,
            model: u.model,
            ms: e.durationMs,
          }
        : cur.lastTurn
      // A turn's usage sums every request in it (each tool call re-reads the
      // context), so it overstates the context many times over. The live
      // window figure is the last request's own size: use it, and fall back to
      // the turn's figures only when the engine has not reported one.
      const fromTurn = u
        ? u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens + u.output_tokens
        : 0
      return {
        ...cur,
        lastTouchAt: now,
        turns: cur.turns + 1,
        lastTurn: turn,
        model: u?.model || cur.model,
        totals: u
          ? {
              input: cur.totals.input + u.input_tokens,
              output: cur.totals.output + u.output_tokens,
              cacheRead: cur.totals.cacheRead + u.cache_read_input_tokens,
              cacheWrite: cur.totals.cacheWrite + u.cache_creation_input_tokens,
            }
          : cur.totals,
        contextTokens: usage.context.tokens || fromTurn || cur.contextTokens,
        windowTokens: usage.context.window || cur.windowTokens,
        costUsd: usage.cost?.usd ?? cur.costUsd,
      }
    })

    return next(e)
  })

  // A model switch forfeits the cache and tells the real TTL.
  on('classic.PostModelSwitch', async ($, e, next) => {
    const now = await $.clock.now()
    const ttlMs = ttlOf(e.cache_ttl)
    await update($, stats, cur => ({
      ...cur,
      ttlMs,
      ttlSource: 'switch' as const,
      model: e.to_model || cur.model,
      contextTokens: e.context_tokens || cur.contextTokens,
      // Cold as of now: the countdown shows it, and keep-warm re-warms it.
      lastTouchAt: e.prompt_cache_warm ? cur.lastTouchAt : now - ttlMs,
    }))

    return next(e)
  }).catch(($, e, next) => next(e))

  // The band above the prompt: one quiet warmth row once the chat has made a
  // request (icon, word, dots, time, then actions on the right). Details opens
  // the figures and choices under the row; the cache tax card sits below
  // while a cold send is held.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    const now = await read($, tick)
    const s = await read($, stats)
    const k = await read($, keepWarm)
    const hold = await read($, held)
    if (s.lastTouchAt === null && hold === null) return next(e)
    const els = $.ui.resolve(e)
    const { Box, Button, Text } = els
    const isOpen = await read($, expanded)

    const left = remainingMs(s, now)
    const w = warmthState(left, s.ttlMs)
    const o = outlook(s, limits.priceOverride)
    const isWarning =
      hold === null &&
      !k.isOn &&
      left !== null &&
      left > 0 &&
      left <= warnMs(s.ttlMs) &&
      (await read($, letGo)) !== s.lastTouchAt

    // The collapsed row, segmented: icon and state, then small labels over
    // their figures split by thin dividers, the keep-warm pill and a large
    // chevron on the right. Every piece of text toggles the details; only
    // the pill does something else. (A Button holds text alone, so the icon
    // and the dividers are not pressable.)
    const isCold = left !== null && left <= 0
    const time = left === null ? '—' : isCold ? span(-left) : left <= warnMs(s.ttlMs) ? clock(left) : span(left)
    const nextUsd = isCold ? o.recacheUsd : cacheReadUsd(s.contextTokens, s.model, limits.priceOverride)
    const toggle = () => {
      void update($, expanded, cur => !cur)
    }
    const lit = dotsLit(left, s.ttlMs)
    const divider = <Text color="subtle">│</Text>
    // Label and figure are both buttons, so the desktop's button padding
    // indents them alike and they line up on the left.
    const segment = (id: string, name: string, value: string) => (
      <Box flexDirection="column" alignItems="flex-start" flexShrink={0}>
        <Button key={`band-seg-${id}-label`} label={isOpen ? 'Hide details' : 'Show details'} plain onPress={toggle}>
          <Text dimColor size="caption">
            {name}
          </Text>
        </Button>
        <Button key={`band-seg-${id}`} label={isOpen ? 'Hide details' : 'Show details'} plain onPress={toggle}>
          <Text weight="medium" tabular>
            {value}
          </Text>
        </Button>
      </Box>
    )

    const pill = isWarning ? (
      <Box gap={2} alignItems="center">
        <Button
          key="warn-keep-1h"
          variant="primary"
          onPress={() => {
            void setKeepWarm($, true, limits, ONE_HOUR)
          }}
        >
          Keep warm 1h · {usd(keepWarmUsd(o, s, ONE_HOUR))}
        </Button>
        <Button
          key="warn-let-go"
          plain
          onPress={() => {
            void update($, letGo, () => s.lastTouchAt)
          }}
        >
          Let it go
        </Button>
      </Box>
    ) : k.isOn ? (
      <Button
        key="band-stop"
        label="Stop keep-warm"
        onPress={() => {
          void setKeepWarm($, false, limits)
        }}
      >
        <Text color={AMBER}>✓ Kept warm till {k.until === null ? 'stopped' : hhmm(k.until)}</Text>
      </Button>
    ) : (
      <Button
        key="band-keep-warm"
        onPress={() => {
          void setKeepWarm($, true, limits)
        }}
      >
        Keep warm
      </Button>
    )

    const row = (
      <Box justifyContent="space-between" alignItems="center" flexWrap="wrap" columnGap={2}>
        <Box columnGap={2} alignItems="center" flexWrap="wrap">
          <Box alignItems="center" flexShrink={0}>
            {'Svg' in els ? (
              <els.Svg source={shiftedIcon(w.svg)} alt={w.word} width={18} height={16} />
            ) : (
              <Text color={w.color}>{w.glyph}</Text>
            )}
            <Button key="band-seg-state" label={isOpen ? 'Hide details' : 'Show details'} plain onPress={toggle}>
              {w.isCold ? (
                <Text dimColor weight="semibold">
                  {w.word}
                </Text>
              ) : (
                <Text color={AMBER} weight="semibold">
                  {w.word}
                </Text>
              )}
              <Text> </Text>
              <Text color={w.color}>{'●'.repeat(lit)}</Text>
              <Text color="subtle">{'●'.repeat(DOTS - lit)}</Text>
            </Button>
          </Box>
          {divider}
          {segment('time', isCold ? 'cold for' : 'left', time)}
          {s.contextTokens > 0 && divider}
          {s.contextTokens > 0 && segment('context', 'context', tokens(s.contextTokens))}
          {s.contextTokens > 0 && divider}
          {s.contextTokens > 0 && segment('next', 'next msg', usd(nextUsd))}
        </Box>
        <Box gap={2} alignItems="center" flexShrink={0}>
          {pill}
          <Button key="band-details" label={isOpen ? 'Hide details' : 'Show details'} plain onPress={toggle}>
            <Text size="title">{isOpen ? '▲' : '▼'}</Text>
          </Button>
        </Box>
      </Box>
    )
    const open = isOpen ? (
      <Box flexDirection="column" paddingTop={1}>
        {details(els, $, s, k, now, limits, e.props.bodyColumns >= 90 ? 'row' : 'grid')}
      </Box>
    ) : null
    if (hold === null) {
      return isOpen ? (
        <Box flexDirection="column">
          {row}
          {open}
        </Box>
      ) : (
        row
      )
    }

    // The cache tax card, laid out like a stats panel: a header with the
    // actions on the right, then figures in columns split by thin rules.
    const times = hold.warmUsd > 0 ? Math.round(hold.estimateUsd / hold.warmUsd) : null

    return (
      <Box flexDirection="column" gap={1}>
        {row}
        {open}
        <Box flexDirection="column" gap={2} borderStyle="round" borderColor="subtle" paddingX={2} paddingY={1}>
          <Box justifyContent="space-between">
            <Box gap={2} alignItems="center">
              {'Svg' in els ? (
                <els.Svg source={svgIcon(SNOW, GREY)} alt="Cold" width={20} height={20} />
              ) : (
                <Text color="subtle">✻</Text>
              )}
              <Text weight="semibold" size="heading">
                Your message is on hold
              </Text>
              <Text dimColor size="footnote">
                cold {span(hold.coldForMs)}
              </Text>
            </Box>
            <Box gap={2}>
              <Button
                key="pay-and-send"
                variant="primary"
                onPress={() => {
                  void payAndSend($, hold, limits)
                }}
              >
                Pay and send
              </Button>
              <Button
                key="start-fresh"
                plain
                onPress={() => {
                  void startFresh($, hold)
                }}
              >
                Start fresh
              </Button>
              <Button key="show-status" plain onPress={toggle}>
                Show cache status
              </Button>
            </Box>
          </Box>
          <Box gap={6}>
            {stat(els, 'send now', usd(hold.estimateUsd), `${tokens(hold.tokens)} tokens`)}
            {stat(els, 'warm turn', usd(hold.warmUsd), 'cache read', AMBER)}
            {times !== null && times > 1 ? stat(els, 'cold costs', `${times}×`, 'a warm turn', undefined, '▁█') : null}
            {stat(els, 'keep-warm', span(limits.payKeepWarmMs), '✓ after paying')}
          </Box>
          <Text dimColor italic>
            “{quote(hold.text)}”
          </Text>
        </Box>
      </Box>
    )
  })

  // The pane: the same mark at heading size, the details, then the keep-warm
  // switch (hotkey w).
  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const els = $.ui.resolve(e)
    const { Box, Button, Text } = els
    const now = await read($, tick)
    const s = await read($, stats)
    const k = await read($, keepWarm)
    const left = remainingMs(s, now)
    const w = warmthState(left, s.ttlMs)
    const time =
      left === null ? '' : left <= 0 ? `cold for ${span(-left)}` : left <= warnMs(s.ttlMs) ? `${clock(left)} left` : `${span(left)} left`
    const sinceOn =
      k.isOn && s.costAtKeepWarmOn !== null && s.costUsd !== null
        ? ` · ${usd(s.costUsd - s.costAtKeepWarmOn)} since on`
        : ''

    return (
      <Box flexDirection="column" gap={2}>
        <Box flexDirection="column">
          {warmthMark(els, w, dotsLit(left, s.ttlMs), 'heading')}
          <Text weight="medium" tabular>
            {time}
          </Text>
          <Text dimColor size="footnote">
            {ttlLabel(s.ttlMs)} cache{s.model ? ` · ${s.model}` : ''}
          </Text>
        </Box>

        {details(els, $, s, k, now, limits)}

        <Box flexDirection="column" gap={1}>
          {label(els, 'keep-warm')}
          <Button
            key="keep-warm"
            hotkey="w"
            variant={k.isOn ? 'primary' : 'secondary'}
            onPress={() => {
              void setKeepWarm($, !k.isOn, limits)
            }}
          >
            {k.isOn ? 'Keep warm: ON' : 'Keep warm: OFF'}
          </Button>
          {k.isOn ? (
            <Text color={AMBER} size="footnote">
              ✓ until {k.until === null ? 'stopped' : hhmm(k.until)} · {s.pings}/{limits.maxPings} pings
              {sinceOn}
            </Text>
          ) : (
            <Text dimColor size="footnote">
              Off. /{KEEPWARM} 90m, or the button for 6h.
            </Text>
          )}
        </Box>
      </Box>
    )
  })
}
