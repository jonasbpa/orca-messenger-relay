// The bot's relay tools (relay_send, relay_react, relay_history) as one of the bot's own MCP
// servers, registered through Orca's CLI: a plugin's manifest MCP server reaches the agents Orca
// launches in workspaces, not bots, and the plugin API has no bot tools.
import type { Sys } from './system'
import { orcaCli } from './webhooks'

export const TOOL_NAME = 'orca-relay'

/** The command line Orca stores for the tool: the program, quoted, then `mcp` (pinned to the bot when it can be). */
export function toolCommand(program: string, botId: string | null): string {
  return `"${program.replace(/"/g, '')}" mcp${botId ? ` --bot ${botId}` : ''}`
}

/** The command a listed tool runs: Orca's CLI gives it as `detail` (older shapes: command and args). */
function commandOf(tool: Record<string, unknown>): string | null {
  if (typeof tool.detail === 'string' && tool.detail.trim()) return tool.detail
  if (typeof tool.command === 'string') {
    const args = Array.isArray(tool.args) ? (tool.args as unknown[]).filter((a): a is string => typeof a === 'string') : []
    return [tool.command, ...args].join(' ')
  }
  return null
}

const unquoted = (s: string) => s.replace(/"/g, '').replace(/\\/g, '/').toLowerCase().trim()

/**
 * Gives the bot the `orca-relay` tool unless it has one: added when missing, replaced only when
 * the one named `orca-relay` runs another program (a relay build that moved). Never touches the
 * bot's other tools.
 */
export async function ensureRelayTool(sys: Sys, botId: string, command: string): Promise<'present' | 'added' | 'replaced'> {
  const listed = await orcaCli(sys, ['bot', 'tools', '--bot', botId], 20000)
  if (!listed.ok) throw new Error(`orca bot tools: ${listed.error}`)
  const own = (listed.result as { own?: unknown } | null)?.own
  const mine = (Array.isArray(own) ? own as Record<string, unknown>[] : []).find((t) => t.name === TOOL_NAME)
  if (mine) {
    const current = commandOf(mine)
    if (!current || unquoted(current) === unquoted(command)) return 'present'
    const removed = await orcaCli(sys, ['bot', 'tools', 'rm', TOOL_NAME, '--bot', botId], 20000, true)
    if (!removed.ok) throw new Error(`orca bot tools rm: ${removed.error}`)
  }
  const added = await orcaCli(sys, ['bot', 'tools', 'add', command, '--name', TOOL_NAME, '--bot', botId], 30000, true)
  if (!added.ok) throw new Error(`orca bot tools add: ${added.error}`)
  return mine ? 'replaced' : 'added'
}
