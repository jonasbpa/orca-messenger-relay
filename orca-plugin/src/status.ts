// The status bar item: how many relays run, and one tooltip line per bot. Pure, so tests read
// exactly what the owner sees.

/** How one bot's relay is doing. */
export type BotRelay =
  | { bot: string; state: 'healthy' }
  | { bot: string; state: 'issues'; connectors: string[] }
  | { bot: string; state: 'not answering' }
  | { bot: string; state: 'not starting' }
  | { bot: string; state: 'stopped' }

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
    case 'not answering':
      return `${r.bot}: relay not answering`
    case 'not starting':
      return `${r.bot}: relay not starting`
    case 'stopped':
      return `${r.bot}: stopped`
  }
}

export function statusItem(relays: BotRelay[]): StatusItem {
  const running = relays.filter((r) => r.state === 'healthy' || r.state === 'issues' || r.state === 'not answering').length
  const stopped = relays.filter((r) => r.state === 'stopped').length
  const failing = relays.filter((r) => r.state === 'not starting').length
  const bad = relays.some((r) => r.state === 'issues' || r.state === 'not answering' || r.state === 'not starting')
  const parts = [running === 0 ? 'No relay running' : `${plural(running, 'relay', 'relays')} running`]
  if (failing) parts.push(`${failing} not starting`)
  if (stopped) parts.push(`${stopped} stopped`)
  const sorted = [...relays].sort((a, b) => a.bot.localeCompare(b.bot))
  return {
    text: parts.join(' · '),
    tone: bad ? 'danger' : stopped ? 'warning' : running ? 'success' : 'neutral',
    tooltip: sorted.length ? sorted.map(line).join('\n') : 'No relay serves a bot on this computer.'
  }
}
