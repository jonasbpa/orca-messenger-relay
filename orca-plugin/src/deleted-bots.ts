// Whether the bot of a relay is still in Orca. The plugin API has no bots, so this reads two
// lists: the workspaces the host gives (a bot's home folder is one of them, with its bot.json) and
// `orca bot list`. Neither says that a bot was deleted, and several things look the same: Orca
// still starting (an empty list), a bot record it could not read (left out silently), a server out
// of reach, and another Orca profile (its bots are not listed, while the bot folders and this
// plugin's storage are shared). So a bot counts as gone only when all of those are ruled out.
// Both lists also have what is on paired computers. A relay here belongs to a bot of this computer,
// so those entries are left out: the same bot there is neither here nor seen here.
// This only answers where a bot is: what happens to a relay then is not decided here.
import type { OrcaWorkerApi } from 'orca/worker'
import { pathsOf, type Sys } from './system'
import { orcaCli } from './webhooks'

/**
 * `here`: Orca has the bot on this computer. `unknown`: Orca gave no usable answer. `gone`: deleted,
 * for certain. `unlisted`: Orca does not list it here, and it may still be another profile's.
 */
type Presence = 'here' | 'unknown' | 'gone' | 'unlisted'

type Home = { path: string; id: string }

/** The bot ID in a folder's bot.json; null: there is none; undefined: it cannot be read. */
async function botIn(sys: Sys, folder: string): Promise<string | null | undefined> {
  let text: string
  try {
    text = await sys.readText(pathsOf(sys).join(folder, 'bot.json'))
  } catch (err) {
    return ['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException).code ?? '') ? null : undefined
  }
  try {
    const id = (JSON.parse(text) as { id?: unknown } | null)?.id
    return typeof id === 'string' && id.trim() ? id.trim() : undefined
  } catch {
    return undefined
  }
}

/** The bots of this computer in `orca bot list`, or null when the answer is an error or not such a list. */
async function roster(sys: Sys): Promise<{ ids: Set<string>; names: Map<string, string>; complete: boolean } | null> {
  const listed = await orcaCli(sys, ['bot', 'list'], 20000)
  if (!listed.ok) return null
  const { bots, unreachable } = (listed.result ?? {}) as { bots?: unknown; unreachable?: unknown }
  if (!Array.isArray(bots)) return null
  const ids = new Set<string>()
  const names = new Map<string, string>()
  for (const bot of bots as ({ id?: unknown; name?: unknown; server?: unknown } | null)[]) {
    if (typeof bot?.id !== 'string' || !bot.id.trim()) return null
    // A paired server's bot is in the same list and names its server.
    if (bot.server !== undefined && bot.server !== null) continue
    ids.add(bot.id.trim())
    names.set(bot.id.trim(), typeof bot.name === 'string' && bot.name.trim() ? bot.name.trim() : bot.id.trim())
  }
  // Orca lists no bots of its own while its data is not loaded yet.
  return { ids, names, complete: ids.size > 0 && Array.isArray(unreachable) && unreachable.length === 0 }
}

/** The bots Orca lists on this computer, by ID, with their names; null: no usable answer (Orca
 *  lists none of its own while it still starts). */
export async function listedBots(sys: Sys): Promise<Map<string, string> | null> {
  const list = await roster(sys)
  return list?.names.size ? list.names : null
}

/**
 * Where each of these bots is. `seen` holds the bots Orca's bot list already had in this run of the
 * plugin, and gets the ones it has now: switching profiles restarts Orca, so one of them that is
 * missing later was deleted, also when its folder was kept. An open folder with a bot.json is not
 * enough for that: it can be another profile's bot, or a copy.
 */
async function botPresence(sys: Sys, orca: OrcaWorkerApi, botIds: string[], seen: Set<string>): Promise<Map<string, Presence>> {
  const all = (presence: Presence) => new Map(botIds.map((id) => [id, presence]))
  let rows: { kind: string; path: string }[]
  let truncated: boolean
  try {
    const listed = await orca.host.call('workspace.list')
    // The path of a row on another host is one of that computer. Without a host it is this one.
    rows = listed.workspaces.filter((row) => row.kind === 'folder' && (row.hostId ?? 'local') === 'local')
    truncated = listed.truncated !== false
  } catch {
    return all('unknown')
  }
  const homes: Home[] = []
  let unreadable = false
  for (const { path } of rows) {
    const id = await botIn(sys, path)
    if (id) homes.push({ path, id })
    else if (id === undefined) unreadable = true
  }
  const hosted = new Set(homes.map((home) => home.id))
  // Each was in the bot list and still has its folder open: no need to ask Orca's command line.
  if (botIds.every((id) => hosted.has(id) && seen.has(id))) return all('here')

  const list = await roster(sys)
  // The two lists must be of the same Orca, and the bot list may not lack a bot that has a folder.
  const known = homes.filter((home) => list?.ids.has(home.id))
  const sameOrca = known.length > 0 && known.length === homes.length
  if (list && sameOrca) for (const id of list.ids) seen.add(id)
  const certain = !!list?.complete && !truncated && !unreadable && sameOrca
  const answer = new Map<string, Presence>()
  for (const id of botIds) {
    if (hosted.has(id) || list?.ids.has(id)) answer.set(id, 'here')
    else if (!list) answer.set(id, 'unknown')
    else answer.set(id, certain && (seen.has(id) || (await folderGone(sys, id, known))) ? 'gone' : 'unlisted')
  }
  return answer
}

/** How long a bot must be missing, at least, before that counts. */
const CONFIRM_MS = 240000

/**
 * What the looks so far say of a bot. `missing`: not in Orca, by one look only. `unlisted` and
 * `gone` are as in `Presence`, confirmed by a second look some time later.
 */
export type Standing = 'here' | 'unknown' | 'missing' | 'unlisted' | 'gone'

/** Follows which bots Orca has on this computer, from one look to the next. */
export class BotWatch {
  /** Bots that Orca's bot list had in this run of the plugin. */
  private seen = new Set<string>()
  /** Bots Orca does not have: since when, since when for certain, and what that amounts to. */
  private absent = new Map<string, { since: number; goneSince: number | null; standing: Standing }>()

  constructor(private sys: Sys, private orca: OrcaWorkerApi) {}

  async look(botIds: string[], now: number): Promise<Map<string, Standing>> {
    for (const id of this.absent.keys()) if (!botIds.includes(id)) this.absent.delete(id)
    if (!botIds.length) return new Map()
    const answer = await botPresence(this.sys, this.orca, botIds, this.seen)
    return new Map([...answer].map(([id, presence]) => [id, this.note(id, presence, now)]))
  }

  private note(id: string, presence: Presence, now: number): Standing {
    const known = this.absent.get(id)
    if (presence === 'here' || presence === 'unknown') {
      // Without an answer the count starts again. A bot known to be missing stays so, but its
      // being gone for certain has to be confirmed anew.
      if (presence === 'unknown' && known && known.standing !== 'missing') Object.assign(known, { goneSince: null, standing: 'unlisted' })
      else this.absent.delete(id)
      return presence
    }
    const since = known?.since ?? now
    const goneSince = presence === 'gone' ? known?.goneSince ?? now : null
    const standing = goneSince !== null && now - goneSince >= CONFIRM_MS ? 'gone'
      : now - since >= CONFIRM_MS ? 'unlisted' : 'missing'
    this.absent.set(id, { since, goneSince, standing })
    return standing
  }

  /** What the last look said of a bot; undefined: nothing is known to be wrong with it. */
  standing(id: string): Standing | undefined {
    return this.absent.get(id)?.standing
  }

  /** Where the bot is right now. */
  async now(id: string): Promise<Presence> {
    const presence = (await botPresence(this.sys, this.orca, [id], this.seen)).get(id) ?? 'unknown'
    if (presence === 'here') this.absent.delete(id)
    return presence
  }

  forget(id: string): void {
    this.absent.delete(id)
  }
}

/** Whether no bot folder is this bot's any more, where Orca keeps the folders of its bots. One that
 *  cannot be looked into may be: a link to a drive that is not there, or without its bot.json. */
async function folderGone(sys: Sys, botId: string, known: Home[]): Promise<boolean> {
  const { join, dirname, basename } = pathsOf(sys)
  const roots = new Set([join(sys.home, '.orca', 'bots'), ...known.map((home) => dirname(home.path))])
  for (const root of roots) {
    const names = await sys.list(root)
    // A folder that could not be listed looks empty.
    if (known.some((home) => dirname(home.path) === root && !names.includes(basename(home.path)))) return false
    for (const name of names) {
      const id = await botIn(sys, join(root, name))
      if (id === undefined || id === botId) return false
      // Only a stray file, such as Finder's .DS_Store, can be read itself.
      if (id === null && !(await sys.readText(join(root, name)).then(() => true, () => false))) return false
    }
  }
  return true
}
