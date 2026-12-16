// The plugin's worker: finds the Orca bot selected in the left sidebar, keeps which relay serves
// each bot (its URL in storage, its admin token in Orca's encrypted secrets) and talks to that
// relay's admin API. The panel never sees the admin token or a bot token.
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import type { Bot, ConnectorEdit, SettingsEdit, View } from './protocol'
import {
  checkToken,
  connectors,
  type Fetch,
  RelayError,
  relayUrl,
  saveConnector,
  saveSettings,
  waitForRestart
} from './relay'

/** Storage: `{ [botId]: { url } }`. */
const LINKS = 'links'
const tokenKey = (botId: string) => `admin-token:${botId}`

type Links = Record<string, { url: string }>
type Focus = { kind: 'bot'; bot: Bot } | { kind: 'none' } | { kind: 'unknown'; reason: string }

/** Test seams. */
export const deps: { fetch: Fetch; readFile: (path: string) => Promise<string>; restartWait?: Parameters<typeof waitForRestart>[3] } = {
  fetch: (url, init) => fetch(url, init),
  readFile: (path) => readFile(path, 'utf8')
}

async function links(orca: OrcaWorkerApi): Promise<Links> {
  const value = await orca.storage.get(LINKS)
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Links) : {}
}

/**
 * Orca focuses a bot's home folder when the bot is selected; that folder holds bot.json. The
 * worker matches the focused id against its own `workspace.list`, so both ids have one form.
 */
export async function focusedBot(orca: OrcaWorkerApi): Promise<Focus> {
  let workspaceId: string | undefined
  try {
    const context = await orca.host.call('workspace.readContext')
    if (!context) return { kind: 'none' }
    workspaceId = context.workspaceId
  } catch {
    return { kind: 'unknown', reason: 'Orca did not say which workspace is focused.' }
  }
  if (!workspaceId) return { kind: 'unknown', reason: 'This Orca does not name the focused workspace.' }
  let rows: { id: string; kind: string; path: string }[]
  try {
    rows = (await orca.host.call('workspace.list')).workspaces
  } catch {
    return { kind: 'unknown', reason: 'Orca did not list its workspaces.' }
  }
  const row = rows.find((r) => r.id === workspaceId)
  if (!row) return { kind: 'unknown', reason: 'The focused workspace is not in Orca\'s list.' }
  if (row.kind !== 'folder') return { kind: 'none' }
  let parsed: unknown
  try {
    parsed = JSON.parse(await deps.readFile(join(row.path, 'bot.json')))
  } catch {
    // No bot.json (a project folder) or not JSON: not a bot.
    return { kind: 'none' }
  }
  const { id, name } = (parsed ?? {}) as { id?: unknown; name?: unknown }
  if (typeof id === 'string' && id.trim() && typeof name === 'string' && name.trim()) {
    return { kind: 'bot', bot: { id: id.trim(), name: name.trim() } }
  }
  return { kind: 'none' }
}

async function viewFor(orca: OrcaWorkerApi, bot: Bot): Promise<View> {
  const link = (await links(orca))[bot.id]
  if (!link) return { focus: 'bot', bot, link: null }
  const token = await orca.secrets.get(tokenKey(bot.id))
  if (!token) {
    return { focus: 'bot', bot, link, relay: null, error: 'The admin token for this relay is missing. Link the relay again.' }
  }
  try {
    return { focus: 'bot', bot, link, relay: await connectors(deps.fetch, link.url, token), error: null }
  } catch (err) {
    return { focus: 'bot', bot, link, relay: null, error: message(err) }
  }
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

async function view(orca: OrcaWorkerApi): Promise<View> {
  const focus = await focusedBot(orca)
  if (focus.kind === 'none') return { focus: 'none' }
  if (focus.kind === 'unknown') return { focus: 'unknown', reason: focus.reason }
  return viewFor(orca, focus.bot)
}

/** The bot a request is about must be the one selected: the panel cannot act on another. */
async function selected(orca: OrcaWorkerApi, botId: string): Promise<Bot> {
  const focus = await focusedBot(orca)
  if (focus.kind !== 'bot' || focus.bot.id !== botId) {
    throw new RelayError('Another bot is selected now. Try again.', 'conflict')
  }
  return focus.bot
}

export default function activate(orca: OrcaWorkerApi): void {
  orca.panels.handle('relay.view', () => view(orca))

  orca.panels.handle('relay.link', async ({ botId, url, token }) => {
    const bot = await selected(orca, botId)
    const base = relayUrl(url)
    const secret = checkToken(token)
    // Only a relay that accepts the token is linked.
    await connectors(deps.fetch, base, secret)
    await orca.secrets.set(tokenKey(bot.id), secret)
    const all = await links(orca)
    await orca.storage.set(LINKS, { ...all, [bot.id]: { url: base } })
    orca.log(`linked a relay to bot ${bot.id}`)
    return viewFor(orca, bot)
  })

  orca.panels.handle('relay.unlink', async ({ botId }) => {
    const bot = await selected(orca, botId)
    const { [bot.id]: _gone, ...rest } = await links(orca)
    await orca.storage.set(LINKS, rest)
    await orca.secrets.delete(tokenKey(bot.id))
    return viewFor(orca, bot)
  })

  /** Runs an edit on the selected bot's relay, then waits for the relay to restart. */
  async function edited(botId: string, run: (url: string, token: string) => Promise<void>): Promise<View> {
    const bot = await selected(orca, botId)
    const link = (await links(orca))[bot.id]
    const token = await orca.secrets.get(tokenKey(bot.id))
    if (!link || !token) throw new RelayError('Link a relay to this bot first.', 'conflict')
    await run(link.url, token)
    const relay = await waitForRestart(deps.fetch, link.url, token, deps.restartWait)
    if (!relay) {
      return { focus: 'bot', bot, link, relay: null, error: 'Saved. The relay did not answer after its restart: check its log.' }
    }
    return { focus: 'bot', bot, link, relay, error: null }
  }

  orca.panels.handle('relay.saveConnector', (edit: ConnectorEdit): Promise<View> => {
    const { botId, ...rest } = edit
    return edited(botId, (url, token) => saveConnector(deps.fetch, url, token, rest))
  })

  orca.panels.handle('relay.saveSettings', (edit: SettingsEdit): Promise<View> => {
    const { botId, ...rest } = edit
    return edited(botId, (url, token) => saveSettings(deps.fetch, url, token, rest))
  })
}
