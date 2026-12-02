export type Totals = {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

export type LastTurn = Totals & { model: string; ms: number }

export type Stats = {
  /** When the last main-thread request or response touched the cache, ms since epoch; null before the first. */
  lastTouchAt: number | null
  /** Prompt tokens the next request re-sends (last response's input + cache read + cache write + output). */
  contextTokens: number
  /** The model's context window, in tokens; 0 until known. */
  windowTokens: number
  /** The main loop's model id, as /model shows it; '' until known. */
  model: string
  /** Cache TTL in milliseconds, from config or the last model switch. */
  ttlMs: number
  /** Where ttlMs came from: the mod's config, or a model switch the engine reported. */
  ttlSource: 'config' | 'switch'
  turns: number
  totals: Totals
  lastTurn: LastTurn | null
  /** Session cost in USD as the engine totals it; null where unknown. */
  costUsd: number | null
  /** Session cost when keep-warm was last switched on; null while off. */
  costAtKeepWarmOn: number | null
  pings: number
  lastPingAt: number | null
}

export type KeepWarm = {
  isOn: boolean
  /** When keep-warm switches itself off, ms since epoch; null while off. */
  until: number | null
}

/** A prompt held once because the cache was cold: the text, and the estimate shown. */
export type Held = {
  text: string
  heldAt: number
  /** How long the cache had been cold when the prompt was held, in ms. */
  coldForMs: number
  tokens: number
  /** Re-writing `tokens` into the cache: the card's "Send it now" figure. */
  estimateUsd: number
  /** The cache-write price used, USD per million tokens. */
  writeUsdPerMillion: number
  /** What the same turn would cost on a warm cache (a cache read). */
  warmUsd: number
  /** A `/cache-warm preview` card: its buttons only close it, nothing is sent. */
  isPreview?: boolean
}

declare module 'claude-code' {
  interface PluginState {
    'cache-warmth': {
      stats: Shaped<Stats>
      keepWarm: Shaped<KeepWarm>
      held: Shaped<Held | null>
      /** Milliseconds since the epoch, written once a second so the countdown redraws. */
      tick: number
      /** The `lastTouchAt` whose 5-minute warning the person dismissed ("Let it go"). */
      letGo: number | null
      /** Whether the band's Details are open under the warmth row. */
      expanded: boolean
    }
  }
}
