// The status bar item: how many relays run, and one tooltip line per bot. Pure, so tests read
// exactly what the owner sees.
import type { BotPart, Connector, RelayShown } from './protocol'
import { answers } from './shown'

/** How one bot's relay is doing. */
export type BotRelay = BotState & {
  /** One of the bots of the relay for several. */
  shared?: boolean
}

type BotState =
  | { bot: string; state: 'healthy' }
  | { bot: string; state: 'issues'; connectors: string[] }
  | { bot: string; state: 'starting' }
  /** Running, but not reaching the bot yet: no channel connected, or no webhook. */
  | { bot: string; state: 'setup'; missing: string[] }
  | { bot: string; state: 'not answering' }
  | { bot: string; state: 'not starting' }
  | { bot: string; state: 'stopped' }
  /** Its relay runs, but this bot of it does not: a mistake in its settings, or it waits after crashes. */
  | { bot: string; state: 'off' }
  /** Not running, and Orca does not have its bot. */
  | { bot: string; state: 'no bot' }

export type StatusItem = { text: string; tone: 'neutral' | 'success' | 'warning' | 'danger'; tooltip: string }

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

function line(r: BotRelay): string {
  switch (r.state) {
    case 'healthy':
      return `${r.bot}: healthy`
    case 'issues': {
      const names = r.connectors.map((c) => `\`${c}\``).join(', ')
      return `${r.bot}: ${names} ${r.connectors.length === 1 ? 'has' : 'have'} issues`
    }
    case 'setup':
      return `${r.bot}: ${r.missing.join(', ')}`
    case 'starting':
      return `${r.bot}: starting channels`
    case 'not answering':
      return `${r.bot}: relay not answering`
    case 'not starting':
      return `${r.bot}: relay not starting`
    case 'off':
      return `${r.bot}: off, see its page`
    case 'stopped':
      return `${r.bot}: stopped`
    case 'no bot':
      return `${r.bot}: not in Orca any more, its relay is left`
  }
}

export function statusItem(relays: BotRelay[]): StatusItem {
  const up = relays.filter((r) => ['healthy', 'issues', 'starting', 'setup', 'not answering', 'off'].includes(r.state))
  // The bots of the shared relay have one relay between them.
  const running = up.filter((r) => !r.shared).length + (up.some((r) => r.shared) ? 1 : 0)
  const stopped = relays.filter((r) => r.state === 'stopped').length
  const failing = relays.filter((r) => r.state === 'not starting').length
  const left = relays.filter((r) => r.state === 'no bot').length
  const bad = relays.some((r) => r.state === 'issues' || r.state === 'off' || r.state === 'not answering' || r.state === 'not starting')
  const parts = [running === 0 ? 'No relay running' : `${plural(running, 'relay', 'relays')} running`]
  if (failing) parts.push(`${failing} not starting`)
  if (stopped) parts.push(`${stopped} stopped`)
  if (left) parts.push(`${left} without a bot`)
  // Orca shows the tooltip on one line (it ignores line breaks): bots that need a look first,
  // worst first, healthy last, joined with a dot.
  const order: BotRelay['state'][] = ['not starting', 'not answering', 'off', 'issues', 'setup', 'no bot', 'stopped', 'starting', 'healthy']
  const sorted = [...relays].sort((a, b) => order.indexOf(a.state) - order.indexOf(b.state) || a.bot.localeCompare(b.bot))
  return {
    text: parts.join(' · '),
    tone: bad ? 'danger' : stopped || left || relays.some((r) => r.state === 'setup' || r.state === 'starting') ? 'warning' : running ? 'success' : 'neutral',
    tooltip: sorted.length ? sorted.map(line).join(' · ') : 'No relay serves a bot on this computer.'
  }
}

/**
 * A running relay is healthy with a connected channel and a webhook. A connector in
 * the middle of startup reports progress before setup checks.
 */
export function relayHealth(info: RelayShown, shared = false): BotRelay[] {
  return info.bots.map((bot) => ({
    ...botHealth(bot, info.connectors.filter((c) => answers(c, bot.id))),
    ...(shared ? { shared } : {})
  }))
}

function botHealth(info: BotPart, connectors: Connector[]): BotRelay {
  if (!info.running) return { bot: info.name, state: 'off' }
  const enabled = connectors.filter((c) => c.enabled)
  const bad = enabled.filter((c) => c.state && !['connected', 'starting'].includes(c.state)).map((c) => c.id)
  if (bad.length) return { bot: info.name, state: 'issues', connectors: bad }
  if (enabled.some((c) => c.state === 'starting') && !enabled.some((c) => c.state === 'connected')) {
    return { bot: info.name, state: 'starting' }
  }
  const missing: string[] = []
  if (!enabled.some((c) => c.state === 'connected' || c.state === 'starting')) missing.push('no channel')
  if (!info.webhook?.configured) {
    const held = info.pending?.buffered ?? 0
    missing.push(held > 0 ? `no webhook (${held} waiting)` : 'no webhook')
  }
  return missing.length ? { bot: info.name, state: 'setup', missing } : { bot: info.name, state: 'healthy' }
}
