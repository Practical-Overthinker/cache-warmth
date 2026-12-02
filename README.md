# cache-warmth

A pane beside the chat that shows whether the session's prompt cache is still warm, a countdown to when it goes cold, the tokens each turn consumed (cache read, cache write, fresh input, output), the session cost and what re-caching the current context would cost.

The pane uses the same style as the band: the warmth status and draining bar at the top, then three figures in columns (context, re-cache, session cost), then short sections for the next step, keep-warm and token counts.

## How it should look

Collapsed, above the prompt box:

![The collapsed warmth row: flame, Warm and ten amber dots, then left 59m, context 508k, next msg $0.20, a Keep warm button and a down chevron](docs/collapsed.png)

Collapsed, with keep-warm on:

![The collapsed warmth row with an amber "Kept warm till 16:18" pill in place of the Keep warm button](docs/collapsed-keep-warm.png)

With the details open (click any figure or the chevron):

![The warmth row with details open: four tiles answering Cache paying off?, How full is this chat?, Next message cost? and Should I keep it warm?](docs/details.png)

With the details open and keep-warm off. From half full, a callout at the bottom suggests compacting, coloured by how full the chat is:

![Details open with keep-warm off: 1h, 3h and 6h keep-warm buttons in the last tile, and an amber callout "Getting big: compacting now is cheaper than later" with a Compact button](docs/details-keep-warm-off.png)

These are the Claude desktop app with the band at full width, in dark mode. If yours looks different, it is almost always one of these:

- **Claude Code version.** Built and tested on Claude Code 2.1.331. An older app may skip parts it does not know (icons, text sizes, the ring) or draw them plainly. Update the desktop app first.
- **Desktop app vs terminal.** The flame, snowflake and context ring are drawn as images only in the desktop app. The terminal shows ● ◐ ✻ and a quarter-circle glyph instead, and its buttons look like `[ Keep warm ]`.
- **Band width.** With 70 columns or more the four tiles sit in one row. Narrower (a side panel open, a small window) they form a 2×2 grid. The side pane (`/cache-warm`) stacks them.
- **Light mode.** The amber, green and red are fixed colours, so they read a little differently on a light background.
- **The ring's colour** follows how full the chat is: green with room to spare, pale amber at half full, amber at 70%, red from 85%.
- **The keep-warm pill** reads *Keep warm* until you switch it on, then *✓ Kept warm till HH:MM* in amber.

**Warmth row.** One quiet row sits above the prompt box once the chat has sent its first message: an icon, a status word and ten dots, then the time left. A flame and amber dots while the cache is **Warm**; a paler flame and fewer dots while it is **Cooling**; a grey snowflake and no lit dots once it is **Cold**. The dots go out one by one as the TTL runs down, and the time turns into a live m:ss countdown in the last minutes. On desktop the icons are drawn as SVG; the terminal shows ● ◐ ✻ instead.

Beside the dots, small labels sit over their figures: time **left** (or **cold for**), **context** size and the **next msg** cost. On the right are a keep-warm pill (**Keep warm** when off; **✓ Kept warm till 16:37** when on, which turns it off) and a large ▾ / ▴ chevron. Clicking the state or any figure also opens or closes the details: four tiles right under the row (cache, context, next message, next step). The side pane (`/cache-warm`) shows the same, with the raw token counts and the keep-warm switch.

**Cache tax card.** When the cache has gone cold, your next message is held on a card above the prompt box. Its header says how long the cache has been cold, with the buttons on the right. Under it, four figures in columns: "send now" (re-writing the context into the cache, about 1.25x the model's input price per token for a 5m cache, 2x for 1h), "warm turn" (a cache read, 0.1x), "cold costs" (how many times more), and "keep-warm" (how long paying holds the cache). The held text sits at the bottom. Buttons:
- **Pay and send** sends the message and switches keep-warm on for 3 hours (config: `payKeepWarmHours`).
- **Start fresh** compacts this chat to a summary, then asks Claude to open a new sub-chat with that summary as its brief and your message as its first task.
- **Show cache status** opens the pane.
Pressing Enter again also sends the held message. `/cache-warm preview` shows the card with sample numbers; its buttons only close it. Turn the hold off in the config menu.

**Next step (in the pane).** Weighs keep-warm against coming back cold: what one ping costs, what re-caching costs, and how long you can be away before keeping warm stops being the cheaper choice. Buttons switch keep-warm on for 1h, 3h or 6h, each with its cost. The context tile always has **Compact** and **New chat** buttons; New chat asks Claude, as your words, to open a new chat seeded with a summary of this one. While the cache is warm and the context window is at least half full, a one-line callout suggests **Compact** with the warm and cold cost of compacting (estimates; the summary is assumed at about 4k output tokens). It gets louder as the window fills: a pale hint from 50%, amber from 70%, red from 85%. The context ring uses the same colours. Details shows four tiles, read left to right: **cache** (share of input served from the cache, and what that saved), **context** (how full the window is), **next message** (its cost while warm and if cold) and **next step** (keep-warm choices). Each is titled by the question it answers. The raw token counts are in the side pane.

**Cold warning.** Five minutes before the cache goes cold (a third of the TTL for a 5m cache), with keep-warm off, a toast appears once and the warmth row swaps its actions for **Keep warm 1h** (with its cost) and **Let it go**, and shows what coming back cold would cost.

**Keep warm.** `/keepwarm` keeps the cache warm for 6 hours, `/keepwarm 90m` or `/keepwarm 2h` for that long, `/keepwarm off` stops it. The pane's **Keep warm** button (hotkey `w` while the pane has focus) is the 6 hour version. While on, the mod pings Claude with a one-word prompt shortly before the cache would expire. Each ping re-reads the whole context from the cache plus a tiny reply; the pane shows pings run and cost since the toggle went on. Pings only run while Claude Code stays open.

Settings (config menu): cache TTL assumed (`5m` or `1h`, replaced by the real value after a model switch), seconds before expiry to ping, the ping cap, the cold-send hold, the keep-warm hours "Pay and send" switches on, and an input price override for the estimate.

## Install

At the prompt of a terminal session:

```
/plugin install cache-warmth --marketplace Practical-Overthinker/cache-warmth
```

Answer `y` to add the marketplace, then pick a scope (user is first). From a shell instead:

```bash
claude plugin install cache-warmth --marketplace Practical-Overthinker/cache-warmth
```

In the desktop app, where `/plugin` does not run: click + next to the prompt box, then Plugins, Add marketplace with `Practical-Overthinker/cache-warmth`, then Add plugin.

The warmth row appears above the prompt box after your first message; `/cache-warm` opens the side pane. Prices are estimated from the model's list price; to use your own input price, set `inputUsdPerMillion` in the mod's config.
