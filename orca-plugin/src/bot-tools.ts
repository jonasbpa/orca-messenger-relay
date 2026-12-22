// The bot's relay tools (relay_send, relay_react, relay_history) as one of the bot's own MCP
// servers, registered through Orca's CLI: a plugin's manifest MCP server reaches the agents Orca
// launches in workspaces, not bots, and the plugin API has no bot tools.
import type { Sys } from './system'
import { orcaCli } from './webhooks'

export const TOOL_NAME = 'orca-relay'

/** The command Orca stores for the tool, pinned to the selected bot. */
export function toolCommand(program: string, botId: string): string {
  if (!/^[a-zA-Z0-9_][a-zA-Z0-9_-]*$/.test(botId)) throw new Error('This bot ID cannot be used in a relay tool command.')
  return `"${program.replace(/"/g, '')}" mcp --bot ${botId}`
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

const unquoted = (s: string) => s.replace(/"/g, '').replace(/\\/g, '/').trim()

type Tool = Record<string, unknown>

/** The bot's own tool named `orca-relay`, or undefined (`removing`: also when this Orca has no bot
 *  tools, since the panel cannot have added one there). */
async function relayTool(sys: Sys, botId: string, removing = false): Promise<Tool | undefined> {
  const listed = await orcaCli(sys, ['bot', 'tools', '--bot', botId], 20000)
  if (!listed.ok && listed.unsupported && removing) return undefined
  if (!listed.ok) throw new Error(`orca bot tools: ${listed.error}`)
  const own = (listed.result as { own?: unknown } | null)?.own
  return (Array.isArray(own) ? own as Tool[] : []).find((t) => t.name === TOOL_NAME)
}

async function dropRelayTool(sys: Sys, botId: string): Promise<void> {
  const removed = await orcaCli(sys, ['bot', 'tools', 'rm', TOOL_NAME, '--bot', botId], 20000, true)
  if (!removed.ok) throw new Error(`orca bot tools rm: ${removed.error}`)
}

/** Takes the tool back when the bot's relay goes. One that runs something else is not ours: it stays. */
export async function removeRelayTool(sys: Sys, botId: string): Promise<boolean> {
  const mine = await relayTool(sys, botId, true)
  const command = unquoted(mine ? commandOf(mine) ?? '' : '')
  if (!/(^|\/)orca-relay(\.exe)? mcp( |$)/i.test(command)) return false
  await dropRelayTool(sys, botId)
  return true
}

/**
 * Gives the bot the `orca-relay` tool unless it has one: added when missing, replaced only when
 * the one named `orca-relay` runs another program (a relay build that moved). Never touches the
 * bot's other tools.
 */
export async function ensureRelayTool(sys: Sys, botId: string, command: string): Promise<'present' | 'added' | 'replaced'> {
  const mine = await relayTool(sys, botId)
  const current = mine ? commandOf(mine) : null
  if (mine) {
    if (!current || unquoted(current) === unquoted(command)) return 'present'
    await dropRelayTool(sys, botId)
  }
  const added = await orcaCli(sys, ['bot', 'tools', 'add', command, '--name', TOOL_NAME, '--bot', botId], 30000, true)
  if (!added.ok) {
    if (current) {
      const restored = await orcaCli(sys, ['bot', 'tools', 'add', current, '--name', TOOL_NAME, '--bot', botId], 30000, true)
      if (!restored.ok) throw new Error(`orca bot tools add: ${added.error}. Could not restore the previous tool: ${restored.error}`)
    }
    throw new Error(`orca bot tools add: ${added.error}`)
  }
  return mine ? 'replaced' : 'added'
}
