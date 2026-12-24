// What the panel shows of a relay, one form for both kinds: a relay for one bot says things of its
// bot at the top of its answer, one for several in a list. Pure, for the worker, the panel and tests.
import type { Bot, BotPart, Connector, LinkInfo, RelayInfo, RelayRow, RelayShown, Setup, ShownRelay, View } from './protocol'

/** The key of the relay for several bots; every other relay goes by its bot's ID. */
export const SHARED = '*shared'

/** The relay as the panel gets it. `botId`: the bot of a relay for one. */
export function shownRelay(info: RelayInfo, botId: string): RelayShown {
  const { version, editable, readOnly, connectors, build, bots, problems, moves, botName, settings, webhook, delivery, pending, transcription } = info
  const common = { version, editable, readOnly, connectors, ...(build ? { build } : {}) }
  if (bots) return { ...common, bots, problems: problems ?? [], ...(moves ? { moves } : {}) }
  const only: BotPart = {
    id: botId, name: botName, running: true, settings, webhook, pending,
    ...(delivery ? { delivery } : {}), ...(transcription ? { transcription } : {})
  }
  return { ...common, bots: [only], problems: [] }
}

/** Whether this bot answers anywhere on a connection. A connection of a relay for one bot names none. */
export const answers = (c: Connector, botId: string) =>
  c.routes === undefined || c.bot === botId || c.routes.some((r) => r.bot === botId)

/** The bot in a relay's answer, and what the relay says about it. */
export const partOf = (row: RelayRow | undefined, botId: string): BotPart | undefined => row?.relay?.bots.find((b) => b.id === botId)

/** A relay as one of its bots sees it, or null while that bot does not run. */
export function relayOf(row: RelayRow, botId: string): RelayInfo | null {
  const part = partOf(row, botId)
  if (!row.relay || !part?.settings || !part.webhook || !part.pending) return null
  const { bots: _all, problems: _any, moves: _moves, connectors, ...common } = row.relay
  const { settings, webhook, pending, delivery, transcription } = part
  return {
    ...common, botName: part.name, connectors: connectors.filter((c) => answers(c, botId)), settings, webhook, pending,
    ...(delivery ? { delivery } : {}), ...(transcription ? { transcription } : {})
  }
}

/** Which relay a confirmation is about, as it shows it. */
export const shownAs = (row: RelayRow): ShownRelay => ({
  bots: row.bots, ...(row.relay ? { connections: row.relay.connectors.map((c) => c.id) } : {}), ...(row.configFile ? { configFile: row.configFile } : {})
})

/** The relay a bot is in. */
export const relayOfBot = (relays: readonly RelayRow[], botId: string) => relays.find((r) => r.bots.includes(botId))

/** A bot in a relay, and one without. */
export type Linked = { bot: Bot; row: RelayRow; link: LinkInfo; relay: RelayInfo | null; error: string | null; setup: Setup }
export type Unlinked = { bot: Bot; row: null; link: null; setup: Setup }

/** One bot with its relay, or null when there is no such bot. */
export function botView(view: View, botId: string | null): Linked | Unlinked | null {
  const bot = view.bots.find((b) => b.id === botId)
  if (!bot) return null
  const row = relayOfBot(view.relays, bot.id)
  if (!row) return { bot, row: null, link: null, setup: view.setup }
  return { bot, row, link: row.link, relay: relayOf(row, bot.id), error: row.error, setup: { ...view.setup, ...row.program } }
}

/**
 * What a change to a connection was made on: which connection it is and who answers there. An edit
 * names it, and is refused when the relay has something else by then. People are left out: they are
 * added and taken out one by one, so somebody let in meanwhile stays in.
 */
export function seenOf(c: Connector): string {
  const routes = (c.routes ?? []).map((r) => [r.id, r.bot ?? '', r.read, r.senders]).sort((a, b) => (a[0] < b[0] ? -1 : 1))
  return JSON.stringify([c.id, c.kind, c.channel, c.preset ?? '', c.bot ?? '', routes])
}
