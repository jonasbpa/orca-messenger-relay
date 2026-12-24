// The plugin's worker. It finds the Orca bot selected in the left sidebar and that bot's relay:
// a relay on this machine says which bot it serves in its discovery file (no URL or token is
// typed), one on another machine is linked by URL and admin token (kept in Orca's secrets). It
// sets relays up and runs them as a logon service or inside Orca, follows their events to keep
// the panels and the status bar current, and never hands a token to the panel.
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { OrcaWorkerApi, PanelRequestContext } from 'orca/worker'
import { follow } from './events'
import {
  binaryInfo,
  binaryVersion,
  changeShared,
  comparablePath,
  createShared,
  findBinary,
  inspectLocalRelay,
  installBinary,
  installService,
  instances,
  ownPrograms,
  readShared,
  recordFile,
  relayUpgradeRelease,
  releaseTarget,
  removePrograms,
  sharedBots,
  stageRelayUpgrade,
  stageLocalRelay,
  supportsPanelRelease,
  startService,
  stopRunning,
  stopService,
  Supervisor,
  moveRecords,
  uninstallService,
  verifyLocalBinary,
  programThere,
  verifyManagedRelay,
  writeShared,
  outboxOf,
  type Instance,
  type Managed
} from './local'
import { plain } from './plain'
import type { Bot, BotAvatar, BotRow, ConnectorEdit, LeftRelay, LinkInfo, LocalRelayBuild, MoveRow, RelayInfo, RelayMove, RelayRow, RelayShown, RemovalWebhook, ShownRelay, SettingsEdit, Setup, View } from './protocol'
import {
  addBot,
  closeOldAddress,
  checkTelegramToken,
  checkToken,
  connectorJob,
  connectors,
  createInvite,
  markRequest,
  moveBack,
  moveHere,
  olderVersion,
  pairing,
  RelayError,
  relayUrl,
  removeBot,
  removeConnector,
  reviewConnector,
  revokeInvite,
  saveBot,
  saveConnector,
  saveSettings,
  sendTest,
  startJob,
  turnOn,
  waitForRestart
} from './relay'
import { answers, SHARED, seenOf, shownAs, shownRelay } from './shown'
import { pathsOf, realSys, relayPaths, type Sys } from './system'
import { relayHealth, statusItem, type BotRelay } from './status'
import { listWebhooks, webhooksOfConfig, type UsedWebhook } from './webhooks'
import { ensureRelayTool, toolCommand } from './bot-tools'
import { BotWatch, listedBots } from './deleted-bots'
import { clearMovedPrograms, deleteAutomation, onlyWebhook, removalProgram, removeFolder, removeManagedRelay, removeSharedBot, webhookToDelete, type OtherConfig, type Removal } from './removal'
import { dropMoved, moveIn, moveOf, moveOut, setAside, settleMove, type Moved, type MoveTools } from './moves'
import { recoverUpdate, updateShared } from './shared-update'
import { checkTranscriptionPath, downloadWhisperModel, inspectAcceleration, inspectTranscription, type ModelDownload } from './transcription'
import { WHISPER_MODELS } from './transcription-models'

/** Storage: relays on other machines. Legacy links lack a credential ID. */
const REMOTE = 'links'
/** Storage: relays the plugin set up, `{ [botId]: Managed }`. */
const MANAGED = 'managed'
/** Storage: relays on their way into the relay for several, and moved there, `{ [configFile]: Moved }`. */
const MOVES = 'moves'
type RemoteLink = { url: string; id?: string }
const tokenKey = (botId: string, link: RemoteLink) => link.id ? `admin-link:${link.id}` : `admin-token:${botId}`
/** Storage: removing the downloaded programs was started and has not finished. */
const REMOVING_PROGRAM = 'removingProgram'
const STATUS_ITEM = 'relay'

type Focus = { kind: 'bot'; bot: Bot } | { kind: 'none' } | { kind: 'unknown'; reason: string }
type Reach = { url: string; token: string; kind: 'local' | 'remote'; instance?: Instance; linkId?: string }

/** Whether a running relay is the one with this key. */
const isRelay = (i: Instance, key: string) => (key === SHARED ? !!i.bots : i.orcaBotId === key)

/** The relay says it is not an official release program (older relays say nothing). */
const isLocalBuild = (running: { version: string; build?: { official?: boolean } }) => running.build?.official === false

/** A relay on another computer, as the one bot it is linked to sees it. */
const onlyFor = (relay: RelayShown, botId: string): RelayShown =>
  ({ ...relay, bots: relay.bots.filter((b) => b.id === botId), connectors: relay.connectors.filter((c) => answers(c, botId)) })

/** Test seams. */
export const deps: {
  sys: Sys
  version: string | null
  restartWait?: Parameters<typeof waitForRestart>[3]
  localWaitMs: number
  /** How long an update of the relay for several bots has to bring everything back. */
  updateWaitMs: number
  /** How long a move whose answer was lost, or that has to be settled, is waited for. */
  moveWaitMs: number
  /** When an update still under way is answered; Orca gives a request at most 120 s. */
  answerMs: number
  /** How often the status bar is refreshed; 0: only after events (tests). */
  statusEveryMs: number
  /** How often the bots of the relays are looked for in Orca. */
  botsEveryMs: number
  now(): number
} = { sys: realSys(), version: null, localWaitMs: 20000, updateWaitMs: 60000, moveWaitMs: 180000, answerMs: 100000, statusEveryMs: 15000, botsEveryMs: 300000, now: () => Date.now() }

async function record<T>(orca: OrcaWorkerApi, key: string): Promise<Record<string, T>> {
  const value = await orca.storage.get(key)
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, T>) : {}
}

const recordWrites = new WeakMap<OrcaWorkerApi, Promise<void>>()

async function setRecord<T>(orca: OrcaWorkerApi, key: string, botId: string, value: T | null | ((now: T) => T)): Promise<void> {
  const write = (recordWrites.get(orca) ?? Promise.resolve()).then(async () => {
    const { [botId]: now, ...rest } = await record<T>(orca, key)
    // A change to what is there now; what is gone meanwhile does not come back.
    const next = typeof value !== 'function' ? value : now ? (value as (now: T) => T)(now) : null
    await orca.storage.set(key, (next === null ? rest : { ...rest, [botId]: next }) as never)
  })
  recordWrites.set(orca, write.catch(() => undefined))
  await write
}

/** The plugin's own version: the relay release it installs (orca-plugin.json at the root). */
async function pluginVersion(): Promise<string> {
  if (deps.version) return deps.version
  let version = '0.0.0'
  try {
    const here = decodeURIComponent(new URL('.', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
    const manifest = JSON.parse(await deps.sys.readText(join(here, '..', '..', 'orca-plugin.json')))
    if (typeof manifest.version === 'string') version = manifest.version
  } catch {
    // Keeps 0.0.0: installing then fails with a clear message.
  }
  deps.version = version
  return version
}

const plainPath = (p: string) => {
  const normalized = p.replace(/^\\\\\?\\/, '').replace(/\\/g, '/')
  return deps.sys.platform === 'win32' ? normalized.toLowerCase() : normalized
}
const samePath = (a: string | null | undefined, b: string | null | undefined) => !!a && !!b && plainPath(a) === plainPath(b)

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
  let rows: { id: string; kind: string; path: string; hostId?: string | null }[]
  try {
    rows = (await orca.host.call('workspace.list')).workspaces
  } catch {
    return { kind: 'unknown', reason: 'Orca did not list its workspaces.' }
  }
  // On a paired computer the path is one of that computer. The same path here can hold a folder left
  // from before the bot moved: its relay would then run beside the one the bot has there.
  const paired = (r: { hostId?: string | null }) => !!r.hostId?.startsWith('runtime:')
  const focused = rows.filter((r) => r.id === workspaceId)
  const row = focused.find((r) => !paired(r)) ?? focused[0]
  if (!row) return { kind: 'unknown', reason: "The focused workspace is not in Orca's list." }
  if (row.kind !== 'folder' || paired(row)) return { kind: 'none' }
  const bot = await botOf(row.path)
  return bot ? { kind: 'bot', bot } : { kind: 'none' }
}

/** The bot whose home folder this is, or null: no bot.json (a project folder), or not a bot's. */
async function botOf(folder: string): Promise<Bot | null> {
  let parsed: unknown
  try {
    parsed = JSON.parse(await deps.sys.readText(pathsOf(deps.sys).join(folder, 'bot.json')))
  } catch {
    return null
  }
  const { id, name, avatar } = (parsed ?? {}) as { id?: unknown; name?: unknown; avatar?: unknown }
  if (typeof id !== 'string' || !id.trim() || typeof name !== 'string' || !name.trim()) return null
  const picture = await botAvatar(avatar).catch(() => null)
  return { id: id.trim(), name: name.trim(), ...(picture ? { avatar: picture } : {}) }
}

const avatars = new Map<string, BotAvatar | null>()

/**
 * The picture Orca shows for a bot, from its bot.json `avatar`: `mascot:<id>` is one of the
 * mascot images Orca ships (read from Orca's own files, so it matches its version), any other
 * text is an emoji. An uploaded picture (`upload:...`) is not readable here: the panel then
 * shows the initial.
 */
export async function botAvatar(value: unknown): Promise<BotAvatar | null> {
  if (typeof value !== 'string' || !value.trim()) return null
  if (avatars.has(value)) return avatars.get(value) ?? null
  let found: BotAvatar | null = null
  const mascot = /^mascot:([A-Z][0-9]{1,2})$/.exec(value)
  if (mascot) {
    const { join, dirname } = pathsOf(deps.sys)
    const here = dirname(deps.sys.execPath)
    for (const resources of [join(here, 'resources'), join(here, '..', 'Resources')]) {
      const dir = join(resources, 'app.asar.unpacked', 'out', 'renderer', 'assets')
      const file = (await deps.sys.list(dir).catch(() => [] as string[])).find((f) => f.startsWith(`${mascot[1]}-`) && f.endsWith('.svg'))
      if (!file) continue
      const svg = await deps.sys.readText(join(dir, file)).catch(() => '')
      if (svg.startsWith('<svg') && svg.length < 256 * 1024) {
        found = { kind: 'image', src: `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}` }
        break
      }
    }
  } else if (!value.includes(':') && value.length <= 16 && !/[A-Za-z0-9]/.test(value)) {
    found = { kind: 'emoji', text: value }
  }
  avatars.set(value, found)
  return found
}

/** The bots whose home folder Orca has open on this computer, by bot ID. */
async function folderBots(orca: OrcaWorkerApi): Promise<Map<string, { bot: Bot; home: string }>> {
  const found = new Map<string, { bot: Bot; home: string }>()
  let rows: { kind: string; path: string; hostId?: string | null }[]
  try {
    rows = (await orca.host.call('workspace.list')).workspaces
  } catch {
    return found
  }
  for (const row of rows) {
    if (row.kind !== 'folder' || (row.hostId ?? 'local') !== 'local') continue
    const bot = await botOf(row.path)
    if (bot && !found.has(bot.id)) found.set(bot.id, { bot, home: row.path })
  }
  return found
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

type OneRelayEdit = <T>(botId: string, edit: () => Promise<T>) => Promise<T>

class Relays {
  private modelJobs = new Map<string, { progress: ModelDownload; abort: AbortController }>()
  private supervisor: Supervisor
  private following = new Map<string, { key: string; stop: AbortController }>()
  private changed: ReturnType<typeof setTimeout> | null = null

  constructor(private orca: OrcaWorkerApi) {
    this.bots = new BotWatch(deps.sys, orca)
    this.supervisor = new Supervisor(deps.sys, () => this.notify(), (l) => orca.log(l))
  }

  /** Tells open panels (and the status bar) that something changed, a few times a second at most. */
  notify(): void {
    if (this.changed) return
    this.changed = setTimeout(() => {
      this.changed = null
      this.orca.panels.post('relay.changed', {})
      void this.refreshStatus()
    }, 300)
  }

  /** The relays the plugin set up, by key. The one for several has its record in its own folder. */
  async managed(): Promise<Record<string, Managed>> {
    const [own, shared] = await Promise.all([record<Managed>(this.orca, MANAGED), readShared(deps.sys)])
    return shared ? { ...own, [SHARED]: shared } : own
  }

  /** The same to show them, or to look after the others, when the record of the shared one cannot be
   *  read. Nothing is added, moved or removed on this. */
  async managedToShow(): Promise<{ managed: Record<string, Managed>; problem?: string }> {
    try {
      return { managed: await this.managed() }
    } catch (err) {
      return { managed: await record<Managed>(this.orca, MANAGED), problem: message(err) }
    }
  }

  async saveManaged(key: string, m: Managed | null): Promise<void> {
    if (key === SHARED) await writeShared(deps.sys, m)
    else await setRecord(this.orca, MANAGED, key, m)
  }

  /** Changes a part of what is saved now, for steps that do not hold the relay's lock. */
  async changeManaged(key: string, change: (m: Managed) => Managed): Promise<void> {
    if (key === SHARED) await changeShared(deps.sys, change)
    else await setRecord<Managed>(this.orca, MANAGED, key, change)
  }

  /** The bots of the relay for several, also while it does not run; empty: there is none. */
  async botsOfShared(live: Instance[], managed: Record<string, Managed>): Promise<{ id: string; name: string }[]> {
    return live.find((i) => i.bots)?.bots ?? (managed[SHARED] ? sharedBots(deps.sys) : [])
  }

  /** How to reach a relay by its key: the one on this machine, else a remote link of that bot. */
  async reach(key: string, live?: Instance[]): Promise<Reach | null> {
    const all = live ?? (await instances(deps.sys))
    const local = all.find((i) => isRelay(i, key))
    if (local) return { url: local.url, token: local.token, kind: 'local', instance: local }
    const remote = (await record<RemoteLink>(this.orca, REMOTE))[key]
    const token = remote ? await this.orca.secrets.get(tokenKey(key, remote)) : null
    if (remote && token) return { url: remote.url, token, kind: 'remote', linkId: remote.id }
    return null
  }

  /** The key of the relay a bot is in: its own, or the shared one. */
  async keyOf(botId: string, live?: Instance[]): Promise<string> {
    const all = live ?? (await instances(deps.sys))
    const { managed } = await this.managedToShow()
    const own = all.some((i) => i.orcaBotId === botId) || !!managed[botId]
    return !own && (await this.botsOfShared(all, managed)).some((b) => b.id === botId) ? SHARED : botId
  }

  /** The running relay of a bot, and what it says about that bot. */
  async botRelay(botId: string) {
    const key = await this.keyOf(botId)
    const reach = await this.reach(key)
    if (!reach) throw new RelayError('This bot has no running relay.', 'conflict')
    const info = await connectors(deps.sys.fetch, reach.url, reach.token)
    const part = shownRelay(info, key).bots.find((b) => b.id === botId)
    // Only a relay for several names its bots: a call for one of them says which.
    return { key, reach, info, part, several: !!info.bots }
  }

  /**
   * The bot, when Orca has it on this computer. A relay here can be left from before its bot moved
   * to a paired one: started again, it would run beside the one there, with the same accounts.
   */
  async botHere(botId: string): Promise<{ bot: Bot; home?: string }> {
    const open = (await folderBots(this.orca)).get(botId)
    if (open) return open
    const listed = await listedBots(deps.sys)
    if (!listed) throw new RelayError('Orca did not say which bots it has, so nothing was changed. Try again in a moment.', 'conflict')
    const name = listed.get(botId)
    if (name === undefined) throw new RelayError('Orca does not have this bot on this computer, so nothing was changed.', 'conflict')
    return { bot: { id: botId, name } }
  }

  /** Whose relay this is, when it may run on this computer. The one for several is nobody's own. */
  async owner(key: string): Promise<Bot> {
    return key === SHARED ? { id: SHARED, name: 'Shared relay' } : (await this.botHere(key)).bot
  }

  /** What to call a bot: as Orca does, else as its relay did. */
  async named(botId: string): Promise<Bot> {
    const known = (await folderBots(this.orca)).get(botId)?.bot
    if (known) return known
    const name = this.listed?.get(botId) ?? (await this.managedToShow()).managed[botId]?.botName ??
      (await instances(deps.sys)).find((i) => i.orcaBotId === botId)?.botName
    return { id: botId, name: name || botId }
  }

  async setup(live: Instance[], managed?: Managed): Promise<Setup> {
    const pinned = managed?.binary
    const binary = pinned ? ((await programThere(deps.sys, pinned)) ? pinned : null) : await findBinary(deps.sys)
    const found = (binary && managed?.binaryVersion) || (binary ? await binaryVersion(deps.sys, binary) : null)
    const version = await pluginVersion()
    const own = await ownPrograms(deps.sys)
    return {
      binary,
      binaryVersion: found,
      version,
      updateAvailable: !!found && olderVersion(found, version),
      canInstall: supportsPanelRelease(version) && releaseTarget(deps.sys.platform, deps.sys.arch) !== null,
      own: { ...own, installed: own.installed || (await this.orca.storage.get(REMOVING_PROGRAM)) === true },
      candidates: live.filter((i) => !i.orcaBotId && !i.bots).map((i) => ({ url: i.url, botName: i.botName, version: i.version }))
    }
  }

  /** Orca's own list of bots (`orca bot list`), as last asked; null: not yet, or no answer. */
  private listed: Map<string, string> | null = null
  private listedAt = 0

  /** Asks Orca which bots it has, now and then. Its command line is slow, so a view uses the last
   *  answer, and is drawn again when this one says something new. */
  private async listBots(): Promise<void> {
    if (!deps.botsEveryMs || deps.now() - this.listedAt < deps.botsEveryMs) return
    this.listedAt = deps.now()
    const listed = await listedBots(deps.sys)
    if (!listed) return
    const before = JSON.stringify([...(this.listed ?? [])])
    this.listed = listed
    if (JSON.stringify([...listed]) !== before) this.notify()
  }

  async view(): Promise<View> {
    const focus = await focusedBot(this.orca)
    void this.listBots().catch(() => undefined)
    const live = await instances(deps.sys)
    const { managed, problem } = await this.managedToShow()
    const [relays, setup, left, folders] = await Promise.all([this.rows(live, managed), this.setup(live), this.left(managed), folderBots(this.orca)])
    const moves = await this.moveRows(live, relays)
    const { unreadable } = await moveRecords(deps.sys)
    const bots = new Map<string, BotRow>()
    if (focus.kind === 'bot') bots.set(focus.bot.id, focus.bot)
    for (const { bot } of folders.values()) bots.set(bot.id, bot)
    for (const [id, name] of this.listed ?? []) if (!bots.has(id)) bots.set(id, { id, name })
    // A bot a relay has stays in the list, whatever Orca says.
    for (const row of relays) {
      for (const id of row.bots) {
        if (bots.has(id)) continue
        const name = row.relay?.bots.find((b) => b.id === id)?.name || (await this.named(id)).name
        bots.set(id, { id, name, ...(this.listed ? { unlisted: true } : {}) })
      }
    }
    return {
      selected: focus.kind === 'bot' ? focus.bot.id : null,
      ...(focus.kind === 'unknown' ? { reason: focus.reason } : {}),
      bots: [...bots.values()].sort((a, b) => a.name.localeCompare(b.name)),
      relays, setup, ...(left.length ? { left } : {}), ...(moves.length ? { moves } : {}), ...(unreadable.length ? { unreadableMoves: unreadable } : {}), ...(problem ? { problem } : {})
    }
  }

  /** Every relay: the shared one first, then those of single bots, then those on other computers. */
  private async rows(live: Instance[], managed: Record<string, Managed>): Promise<RelayRow[]> {
    const here = new Set([...live.flatMap((i) => (i.orcaBotId ? [i.orcaBotId] : [])), ...Object.keys(managed)])
    const linked = Object.keys(await record<RemoteLink>(this.orca, REMOTE)).filter((id) => !here.has(id))
    if (live.some((i) => i.bots)) here.add(SHARED)
    const keys = [...(here.delete(SHARED) ? [SHARED] : []), ...here, ...linked]
    const rows = (await Promise.all(keys.map((key) => this.row(key, live, managed[key])))).filter((row) => row !== null)
    for (const { botId, port, state, error } of Object.values(await this.moves())) {
      if ((state !== 'moving' && state !== 'undoing') || rows.some((r) => r.key === botId)) continue
      const link: LinkInfo = { url: `http://127.0.0.1:${port}`, kind: 'local', mode: null, running: false, moving: true, ...(error ? { moveError: error } : {}) }
      rows.push({ key: botId, shared: false, bots: [botId], link, relay: null, error: null, program: { binary: null, binaryVersion: null } })
    }
    return rows
  }

  moves(): Promise<Record<string, Moved>> {
    return record<Moved>(this.orca, MOVES)
  }

  /** The relays on their way into the shared one, and those that moved there. */
  private async moveRows(live: Instance[], relays: RelayRow[]): Promise<MoveRow[]> {
    const known = relays.find((r) => r.shared)?.relay?.moves
    const kept = await this.moves()
    const about = (config: string, m: Moved, move: RelayMove | undefined): MoveRow => ({
      config, botId: m.botId, bot: m.bot, state: m.state, port: m.port, own: !!m.managed, ...(m.error ? { error: m.error } : {}),
      ...(move?.oldPort ? { oldAddress: true } : {}), ...(move?.undoBlocked ? { undoBlocked: move.undoBlocked } : {})
    })
    const rows = await Promise.all(Object.entries(kept).map(async ([config, m]) => {
      const move = moveOf(deps.sys, known, config)
      // Undone somewhere else, or its bot is gone.
      if (m.state === 'moved' && known && !move) return []
      const ready = m.state === 'waiting' && !live.some((i) => samePath(i.configFile, config)) && (await deps.sys.portFree(m.port))
      return [{ ...about(config, m, move), ...(ready ? { ready } : {}) }]
    }))
    // Moved by the command line, or in another profile of Orca.
    const others = await Promise.all((known ?? []).filter((move) => !move.unfinished && !Object.keys(kept).some((config) => samePath(config, move.config)))
      .map(async (move) => about(move.config, { botId: move.bot, bot: (await this.named(move.bot)).name, state: 'moved', port: move.oldPort ?? 0 }, move)))
    return [...rows.flat(), ...others]
  }

  private async row(key: string, live: Instance[], mine: Managed | undefined): Promise<RelayRow | null> {
    const reach = await this.reach(key, live)
    if (!reach && !mine) return null
    const ours = !!mine && reach?.kind === 'local' && samePath(reach.instance?.configFile, mine.configFile)
    const { binary, binaryVersion: found, updateAvailable, version } = await this.setup(live, !reach || ours ? mine : undefined)
    const file = reach ? reach.instance?.configFile : mine?.configFile
    const base = {
      key, shared: key === SHARED, bots: key === SHARED ? (await this.botsOfShared(live, mine ? { [SHARED]: mine } : {})).map((b) => b.id) : [key],
      program: { binary, binaryVersion: found, updateAvailable: !!updateAvailable }, ...(file ? { configFile: file } : {})
    }
    const updating = {
      ...(mine?.updating || (key === SHARED && this.updates) ? { updating: true } : {}),
      ...(mine?.updateError ? { updateError: mine.updateError } : {})
    }
    if (!reach) {
      // Set up by the plugin, not running now.
      const link: LinkInfo = {
        url: `http://127.0.0.1:${mine!.port}`, kind: 'local', mode: mine!.mode, running: false, stopped: !!mine!.stopped,
        ...(!binary ? { programMissing: true } : updateAvailable || !found ? { upgradeNeeded: true } : {}),
        ...(mine!.serviceLeft ? { serviceLeft: true } : {}), ...(mine!.moveError ? { moveError: mine!.moveError } : {}), ...updating
      }
      return { ...base, link, relay: null, error: null }
    }
    const link: LinkInfo = {
      ...(ours && mine.moveError ? { moveError: mine.moveError } : {}),
      url: reach.url, kind: reach.kind, mode: ours ? mine.mode : null, running: true,
      canUpgrade: ours && !!releaseTarget(deps.sys.platform, deps.sys.arch) &&
        (mine.mode === 'orca' ? !!this.supervisor.binaryFor(key, reach.instance?.pid ?? 0) : key === SHARED && !!binary && !mine.needsServiceInstall),
      ...(ours && !binary ? { programMissing: true } : {}),
      ...(ours && mine.serviceLeft ? { serviceLeft: true } : {}),
      ...(ours && mine.mode === 'service' && mine.needsServiceInstall ? { serviceMissing: true } : {}),
      ...(ours ? updating : {})
    }
    this.follow(key, reach)
    if (ours) for (const id of base.bots) this.giveTool(id, reach.instance)
    try {
      const relay = shownRelay(await this.asked(key, reach), key)
      link.upgradeNeeded = relay.bots.some((b) => b.running && !b.transcription) || olderVersion(relay.version, version)
      // A relay on another computer can serve several bots too: here it stands for the linked one.
      const bots = base.shared ? relay.bots.map((b) => b.id) : base.bots
      return { ...base, bots, link, relay: base.shared ? relay : onlyFor(relay, key), error: null }
    } catch (err) {
      const upgradeNeeded = err instanceof RelayError && err.httpStatus === 404
      return { ...base, link: { ...link, running: upgradeNeeded, upgradeNeeded }, relay: null, error: message(err) }
    }
  }

  /** Relays on other computers that did not answer: until when, and what was said. */
  private away = new Map<string, { until: number; err: unknown }>()

  /** A relay's answer. One on another computer that is away is not waited for again at every look. */
  private async asked(key: string, reach: Reach): Promise<RelayInfo> {
    const known = this.away.get(key)
    if (reach.kind === 'remote' && known && known.until > deps.now()) throw known.err
    try {
      const info = await connectors(deps.sys.fetch, reach.url, reach.token)
      this.away.delete(key)
      return info
    } catch (err) {
      if (reach.kind === 'remote') this.away.set(key, { until: deps.now() + 15000, err })
      throw err
    }
  }

  async binary(managed?: Managed): Promise<string> {
    const bin = managed?.binary ?? await findBinary(deps.sys)
    if (!bin) throw new RelayError('orca-relay is not installed: install it first.', 'conflict')
    if (managed?.binary && !(await programThere(deps.sys, bin))) {
      throw new RelayError('The orca-relay program of this relay is missing: press Install orca-relay first.', 'conflict')
    }
    if (managed?.binarySha256) {
      await verifyLocalBinary(deps.sys, bin, managed.binarySha256)
      return bin
    }
    if (!(await binaryVersion(deps.sys, bin))) {
      throw new RelayError(`${bin} is too old for this panel: update it first.`, 'conflict')
    }
    return bin
  }

  stopFollowing(botId: string): void {
    this.following.get(botId)?.stop.abort()
    this.following.delete(botId)
  }

  /** Follows the current binding for this bot. */
  follow(botId: string, reach: Reach): void {
    const key = JSON.stringify([reach.kind, reach.url, reach.linkId])
    if (this.following.get(botId)?.key === key) return
    this.stopFollowing(botId)
    const stop = new AbortController()
    this.following.set(botId, { key, stop })
    const target = async () => {
      if (reach.kind === 'remote') {
        const link = (await record<RemoteLink>(this.orca, REMOTE))[botId]
        return link?.url === reach.url && link.id === reach.linkId ? reach : null
      }
      // A local relay gets a new session token at each start: read its discovery file again.
      const now = (await instances(deps.sys)).find((i) => i.url === reach.url && isRelay(i, botId))
      return now ? { url: now.url, token: now.token } : null
    }
    void follow(deps.sys.fetch, target, () => this.notify(), stop.signal, deps.sys.sleep).finally(() => {
      if (this.following.get(botId)?.stop === stop) this.following.delete(botId)
    })
  }

  /** Starts a relay the plugin set up, in its mode; one an earlier worker left running is stopped first. */
  async start(botId: string, m: Managed): Promise<void> {
    const bin = await this.binary(m)
    await verifyManagedRelay(deps.sys, bin, botId, m)
    if (m.mode === 'service') {
      if (m.needsServiceInstall) await installService(deps.sys, bin, m)
      else await startService(deps.sys, bin, m)
      return
    }
    if (this.supervisor.running(botId)) return
    const orphan = (await instances(deps.sys)).find((i) => samePath(i.configFile, m.configFile))
    if (orphan && (!isRelay(orphan, botId) || !(await stopRunning(deps.sys, orphan, m.port)))) {
      throw new RelayError(`Port ${m.port} is still taken by an earlier relay. Try again in a moment.`, 'conflict')
    }
    if (!orphan && !(await deps.sys.portFree(m.port))) {
      throw new RelayError(`Another program uses port ${m.port}.`, 'conflict')
    }
    this.supervisor.start(botId, bin, m)
  }

  async stop(botId: string, m: Managed): Promise<void> {
    if (m.mode === 'service') {
      const bin = await this.binary(m)
      await verifyManagedRelay(deps.sys, bin, botId, m)
      await stopService(deps.sys, bin, m)
      return
    }
    await this.supervisor.stop(botId)
    // A service left behind can be what runs it.
    const live = m.serviceLeft ? await this.runningAs(m) : undefined
    if (live && !(await stopRunning(deps.sys, live, m.port))) throw new RelayError('The relay did not stop. Try again in a moment.', 'conflict')
  }

  async runningAs(m: Managed): Promise<Instance | undefined> {
    return (await instances(deps.sys)).find((i) => samePath(i.configFile, m.configFile))
  }

  /** Whether this running relay is the child of this worker, not one its logon service runs. */
  supervised(botId: string, live: Instance | undefined): boolean {
    return !!live && this.supervisor.binaryFor(botId, live.pid) !== null
  }

  /** The other relays the panel set up. */
  private async otherConfigs(botId: string): Promise<OtherConfig[]> {
    return Object.entries(await this.managed()).filter(([id]) => id !== botId)
      .map(([id, other]) => ({ file: other.configFile, botId: id, ...(id === SHARED ? {} : { bot: other.botName }) }))
  }

  /** The webhooks a running relay delivers to, or null: one that cannot say all. Its settings file
   *  fills in what it does not say, such as an older relay that knows fewer forms of the URL. */
  private async webhooksOf(relay: Instance): Promise<UsedWebhook[] | null> {
    const info = await connectors(deps.sys.fetch, relay.url, relay.token).catch(() => null)
    if (!info) return null
    const written = relay.configFile ? webhooksOfConfig(await deps.sys.readText(relay.configFile).catch(() => '[')) : null
    const hooks = shownRelay(info, '').bots.map((b): UsedWebhook | null => {
      const file = info.bots ? written?.find((h) => h.id === b.id) : written?.[0]
      const named = { bot: b.name, id: b.id }
      if (!b.webhook) return file ? { ...file, ...named } : null
      if (b.webhook.configured && !b.webhook.orcaHookId && !b.settings?.envManaged.includes('RELAY_WEBHOOK_URL') && file?.orcaHookId) return { ...file, ...named }
      return !b.webhook.configured || b.webhook.orcaHookId !== undefined ? { ...b.webhook, ...named } : null
    })
    return hooks.every((h) => h !== null) ? hooks as UsedWebhook[] : null
  }

  /** What removing a relay, or one bot of it, would do with the webhooks: for the confirmation. */
  async removalWebhooks(key: string, botId?: string): Promise<RemovalWebhook[]> {
    const { sys } = deps
    const managed = await this.managed()
    const m = managed[key]
    if (!m) throw new RelayError('Only a relay this panel set up can be removed here.', 'conflict')
    const all = await instances(sys)
    const live = all.find((i) => samePath(i.configFile, m.configFile))
    const hooks = (live && await this.webhooksOf(live)) ?? webhooksOfConfig(await sys.readText(m.configFile).catch(() => '['))
    const bots = (key === SHARED ? await this.botsOfShared(all, managed) : [await this.named(key)]).filter((b) => !botId || b.id === botId)
    return Promise.all(bots.map(async ({ id, name }): Promise<RemovalWebhook> => {
      const bot = { botId: id, bot: name }
      const hook = key === SHARED ? hooks?.find((h) => h.id === id) : hooks?.[0]
      if (hook && !hook.configured) return { ...bot, state: 'none' }
      if (hook?.orcaHookId) {
        const listed = (await listWebhooks(sys, id)).hooks.find((h) => h.id === hook.orcaHookId)
        return { ...bot, state: 'known', hookId: hook.orcaHookId, name: listed?.automation ?? null }
      }
      const only = await onlyWebhook(sys, id)
      return only ? { ...bot, state: 'only', hookId: only.id, name: only.name } : { ...bot, state: 'unknown' }
    }))
  }

  /** What to do when the orca-relay program is missing. */
  private async installHint(): Promise<string> {
    return supportsPanelRelease(await pluginVersion()) && releaseTarget(deps.sys.platform, deps.sys.arch)
      ? 'Press Install orca-relay in the Relay tab.'
      : `Download it from the project’s releases on GitHub and put it in ${(await ownPrograms(deps.sys)).folder}.`
  }

  /** Whether the program this bot's relay runs, or would run, is not on this computer. */
  async programMissing(m: Managed | undefined): Promise<boolean> {
    return m?.binary ? !(await programThere(deps.sys, m.binary)) : (await findBinary(deps.sys)) === null
  }

  /** Relays the plugin runs inside Orca start with the worker. */
  async startAll(): Promise<void> {
    await this.recover().catch((err) => this.orca.log(`could not settle an update that did not finish: ${message(err)}`))
    const { managed, problem } = await this.managedToShow()
    if (problem) this.orca.log(problem)
    for (const botId of Object.keys(managed)) {
      try {
        const started = await oneAtATime(botId, async () => {
          // As it is now: starting the others takes a while.
          const m = (await this.managed().catch(() => managed))[botId]
          if (!m || m.mode !== 'orca' || m.stopped || m.updating) return false
          await this.start(botId, m)
          return true
        })
        if (!started) continue
        for (const { id } of botId === SHARED ? await sharedBots(deps.sys) : [{ id: botId }]) this.giveTool(id)
      } catch (err) {
        this.orca.log(`could not start the relay of bot ${botId}: ${message(err)}`)
      }
    }
    await this.refreshStatus()
    await this.settleMoves()
  }

  /**
   * The two folders a removal deletes: a relay's own config and data (WhatsApp session, tokens,
   * buffered messages), and only when they are where the panel puts a bot's relay.
   */
  removalPaths(m: Managed) {
    const { join, dirname } = pathsOf(deps.sys)
    const paths = relayPaths(deps.sys)
    const configDir = join(paths.configDir, 'bots', m.instance)
    const dataDir = join(paths.dataDir, 'bots', m.instance)
    if (!/^[a-z0-9-]+$/.test(m.instance) || !samePath(dirname(m.configFile), configDir)) {
      throw new RelayError('This relay is not in the folder the panel made for it: remove it by hand.', 'conflict')
    }
    return { configDir, dataDir }
  }

  /**
   * The one check before anything is removed, for every way to remove: a move or an undo that has not
   * finished may have its login in either relay, and only that move knows which. Both what the plugin
   * noted and what the relay noted count: a move can be of another Orca profile or the command line.
   */
  async nothingMoves(): Promise<void> {
    const { records, unreadable } = await moveRecords(deps.sys)
    this.readable(unreadable)
    const half = Object.values(await this.moves()).find((m) => m.state === 'moving' || m.state === 'undoing')
    if (half) {
      throw new RelayError(`The move of ${half.bot}’s relay has not finished, and its login may be in either relay, so nothing can be removed or updated now. ` +
        'Press Go back on the Relay tab first.', 'conflict')
    }
    const unfinished = records.find((r) => r.stage !== 'here')
    if (unfinished) {
      throw new RelayError(`The move of ${unfinished.bot.name || unfinished.bot.id}’s relay has not finished, and its login may be in either relay, so nothing can be removed or updated now. ` +
        'Stop the shared relay and start it again: it then takes the move back.', 'conflict')
    }
  }

  private readable(unreadable: string[]): void {
    if (!unreadable.length) return
    throw new RelayError(`What the shared relay noted about a move cannot be read, so it is not known which relay has the login, and nothing can be moved, removed or updated now. ` +
      `Press Set aside on the Relay tab first. The file is ${unreadable[0]}.`, 'conflict')
  }

  /** Puts the notes of moves that nobody can read away. Answers where, and what became of the bots. */
  async setAsideMoves(files: string[]): Promise<string> {
    const { unreadable } = await moveRecords(deps.sys)
    if (!unreadable.length || JSON.stringify([...files].sort()) !== JSON.stringify([...unreadable].sort())) {
      throw new RelayError('The files are not as the confirmation showed them any more, so nothing was changed. Look at it again.', 'conflict')
    }
    for (const { botId } of Object.values(await this.moves())) await this.toolSettled(botId)
    try {
      return await setAside(this.moveTools())
    } finally {
      this.notify()
    }
  }

  /** Refuses a new relay for a bot whose move has not finished. */
  async notMoving(botId: string): Promise<void> {
    if (Object.values(await this.moves()).some((m) => m.botId === botId && (m.state === 'moving' || m.state === 'undoing'))) {
      throw new RelayError('A move of this bot’s relay did not finish. Press Go back on the Relay tab first.', 'conflict')
    }
  }

  /** Refuses what was confirmed for a relay that is not the one the confirmation showed. */
  async asShown(key: string, seen: ShownRelay | undefined): Promise<void> {
    if (!seen) {
      // Every bot and login goes with it: never without saying what was seen.
      if (key === SHARED) throw new RelayError('The confirmation did not say what it showed, so nothing was changed. Open it again.', 'conflict')
      return
    }
    const live = await instances(deps.sys)
    const { managed } = await this.managedToShow()
    const row = (await this.rows(live, managed)).find((r) => r.key === key)
    const now = row && shownAs(row)
    const list = (ids: string[]) => JSON.stringify([...ids].sort())
    const same = now && list(now.bots) === list(seen.bots) &&
      (!now.configFile || !seen.configFile || comparablePath(deps.sys, now.configFile) === comparablePath(deps.sys, seen.configFile)) &&
      // A relay that does not answer cannot say its connections.
      (!now.connections || !seen.connections || list(now.connections) === list(seen.connections))
    if (!same) throw new RelayError('This relay is not as the confirmation showed it any more, so nothing was changed. Look at it again, then confirm.', 'conflict')
  }

  /** Bots whose relay is being removed: they get no relay tool meanwhile. */
  private removing = new Set<string>()

  async remove(botId: string, m: Managed, keepWebhook: boolean, expected?: Pick<Removal, 'expectedHookId' | 'expectedHookIds' | 'alsoDelete'>, botGone = false): Promise<string | null> {
    await this.nothingMoves()
    const { configDir, dataDir } = this.removalPaths(m)
    const shared = Object.entries(await this.managed()).some(([id, other]) => id !== botId && samePath(other.configFile, m.configFile))
    if (shared) throw new RelayError('Another bot uses this relay’s folder: nothing was removed.', 'conflict')
    const named = botId === SHARED ? await this.botsOfShared(await instances(deps.sys), { [SHARED]: m }) : undefined
    // Without its settings, after an attempt that stopped halfway, only the record names them.
    const bots = named && !named.length ? m.removal?.bots ?? named : named
    const whose = bots?.map((b) => b.id) ?? [botId]
    for (const id of whose) this.removing.add(id)
    try {
      for (const id of whose) await this.toolSettled(id)
      this.cancelModel(botId)
      const notice = await removeManagedRelay({
        sys: deps.sys, botId, ...(bots ? { bots } : {}), managed: m, configDir, dataDir, keepWebhook, botGone,
        ...expected,
        program: () => removalProgram(deps.sys, () => this.binary(m), async (bin) => !!(await binaryVersion(deps.sys, bin))),
        webhooksOf: (relay) => this.webhooksOf(relay),
        otherConfigs: await this.otherConfigs(botId),
        installHint: await this.installHint(),
        // A normal stop sends the open batch to the webhook, which another copy of the bot may serve.
        stopChild: () => botGone ? this.supervisor.end(botId) : this.supervisor.stop(botId, 5000),
        save: (next) => this.saveManaged(botId, next),
        nothingMoves: () => this.nothingMoves(),
        ...(bots ? { record: recordFile(deps.sys) } : {})
      })
      await this.saveManaged(botId, null)
      this.stopFollowing(botId)
      // Only the empty folder is left. A program that has it open holds nothing back.
      if (bots) await removeFolder(deps.sys, dataDir).catch((err) => this.orca.log(`left the empty folder ${dataDir}: ${message(err)}`))
      // The data of a bot that moved in stayed in the folder of its old relay.
      return bots ? [notice, ...await dropMoved(this.moveTools())].filter(Boolean).join(' ') || null : notice
    } finally {
      for (const id of whose) this.removing.delete(id)
    }
  }

  /** Waits for a check of this bot's tool that is under way; the next one starts from nothing. */
  private async toolSettled(botId: string): Promise<void> {
    while (this.toolsChecking.has(botId)) await deps.sys.sleep(50)
    this.toolsChecked.delete(botId)
  }

  /** The running relay for several, which is made first when this computer has none. */
  async sharedRelay(mode: Managed['mode']): Promise<Reach> {
    const { sys } = deps
    const managed = await this.managed()
    if (managed[SHARED]?.removal) throw new RelayError('Removing the shared relay did not finish. Remove it again on the Relay tab first.', 'conflict')
    if (!(await instances(sys)).some((i) => i.bots)) {
      let m = managed[SHARED]
      if (m?.stopped && !m.fresh) throw new RelayError('The shared relay is stopped. Start it on the Relay tab, then try again.', 'conflict')
      if (!m) {
        const binary = await this.binary()
        const info = await binaryInfo(sys, binary)
        if (!info?.severalBots) throw new RelayError('This orca-relay serves one bot only: update it first.', 'conflict')
        const taken = [
          ...(await instances(sys)).map((i) => Number(new URL(i.url).port)),
          ...Object.values(managed).map((other) => other.port),
          // Stopped to move here: the port stays its own, for its old address and for the way back.
          ...Object.values(await this.moves()).map((other) => other.port)
        ]
        // Its own program from the start: installing another one changes nothing for it.
        m = { ...await createShared(sys, binary, mode, taken), binary, binaryVersion: info.version }
      }
      // A first attempt that failed can have registered a service the owner does not want now.
      if (m.mode !== mode) m = { ...m, mode, ...(mode === 'orca' ? { serviceLeft: true } : {}) }
      const pending: Managed = { ...m, stopped: true, fresh: true, needsServiceInstall: m.mode === 'service' }
      await this.saveManaged(SHARED, pending)
      await this.start(SHARED, pending)
      await this.waitForManaged(SHARED, pending)
      const { fresh: _made, ...running } = pending
      await this.saveManaged(SHARED, { ...running, stopped: false, needsServiceInstall: false })
    }
    return this.running(SHARED)
  }

  /** Puts a bot into the relay for several. */
  async addToShared(bot: Bot, home: string, mode: Managed['mode']): Promise<void> {
    const { sys } = deps
    const { url, token } = await this.sharedRelay(mode)
    const outbox = outboxOf(sys, home)
    await sys.makeDir(outbox)
    await addBot(sys.fetch, url, token, { id: bot.id, name: bot.name, sendDirs: [outbox] })
    this.giveTool(bot.id)
  }

  /** What a move needs of this worker. */
  private moveTools(): MoveTools {
    const { sys } = deps
    const shared = () => this.running(SHARED)
    return {
      sys, waitMs: deps.moveWaitMs,
      moves: () => this.moves(),
      save: (config, entry) => setRecord(this.orca, MOVES, config, entry),
      managed: () => this.managed(),
      saveManaged: (botId, m) => this.saveManaged(botId, m),
      start: async (botId, m) => {
        await this.start(botId, m)
        await this.waitForManaged(botId, m)
      },
      stop: (botId, m) => (m.mode === 'orca' ? this.supervisor.stop(botId, 5000) : this.stop(botId, m)),
      uninstall: async (m) => uninstallService(sys, await this.binary(m), m),
      running: (m) => this.runningAs(m),
      relayMoves: async () => {
        const reach = await this.reach(SHARED)
        return reach ? (await connectors(sys.fetch, reach.url, reach.token)).moves ?? null : null
      },
      bring: async (config, botId) => {
        const { url, token } = await shared()
        return moveHere(sys.fetch, url, token, { config, bot: await this.movingBot(botId) })
      },
      back: async (id) => {
        const { url, token } = await shared()
        return moveBack(sys.fetch, url, token, id)
      },
      giveTool: (botId) => {
        this.stopFollowing(botId)
        this.toolsChecked.delete(botId)
        this.giveTool(botId)
      },
      changed: () => this.notify()
    }
  }

  private async movingBot(botId: string): Promise<{ id: string; name: string; sendDirs: string[] }> {
    const { bot, home } = await this.botHere(botId)
    return { id: bot.id, name: bot.name, sendDirs: home ? [outboxOf(deps.sys, home)] : [] }
  }

  /** The relay of one bot with this settings file: one the panel set up, one that waits to move, or
   *  one that its owner runs. Refused when it cannot move. */
  async toMove(config: string): Promise<{ entry: Moved; live?: Instance }> {
    const live = (await instances(deps.sys)).find((i) => !i.bots && samePath(i.configFile, config))
    const kept = (await this.moves())[config]
    if (kept?.state === 'moving' || kept?.state === 'undoing') throw new RelayError('A move of this relay did not finish. Press Go back first.', 'conflict')
    if (kept?.state === 'waiting') return { entry: kept, live }
    const own = Object.entries(await this.managed()).find(([key, m]) => key !== SHARED && samePath(m.configFile, config))
    if (own) {
      const [botId, m] = own
      if (m.removal) throw new RelayError('Removing this relay did not finish. Remove it again, or press Start to keep it.', 'conflict')
      const { bot } = await this.botHere(botId)
      await verifyManagedRelay(deps.sys, await this.binary(m), botId, m)
      return { entry: { botId, bot: bot.name, state: 'moving', port: m.port, managed: { ...m, botName: bot.name } }, live }
    }
    if (!live?.orcaBotId) throw new RelayError(live ? 'Link this relay to its bot first.' : 'That relay is not running any more.', 'conflict')
    const { bot } = await this.botHere(live.orcaBotId)
    const { settings, connectors: list } = await connectors(deps.sys.fetch, live.url, live.token)
    if (settings.envManaged.length || list.some((c) => c.envManaged)) {
      throw new RelayError('Settings of this relay come from RELAY_* variables, which the panel cannot move. Stop it, then run orca-relay import --shared where those variables are set.', 'conflict')
    }
    return { entry: { botId: bot.id, bot: bot.name, state: 'waiting', port: Number(new URL(live.url).port) }, live }
  }

  /** What a move would change, or why it cannot be. Nothing is changed. */
  async checkMove(config: string, entry: Moved): Promise<{ notes: string[]; creates?: Managed['mode'] }> {
    // Whether it went through could not be told afterwards.
    this.readable((await moveRecords(deps.sys)).unreadable)
    const reach = await this.reach(SHARED)
    if (!reach) {
      const shared = (await this.managed())[SHARED]
      if (shared && !shared.fresh) throw new RelayError('The shared relay does not run. Start it on the Relay tab, then try again.', 'conflict')
      return { notes: [], creates: entry.managed?.mode ?? 'service' }
    }
    const { moves } = await connectors(deps.sys.fetch, reach.url, reach.token)
    if (!moves) throw new RelayError('Update the shared relay first: its version cannot take in another relay.', 'conflict')
    return { notes: await moveHere(deps.sys.fetch, reach.url, reach.token, { config, bot: await this.movingBot(entry.botId), check: true }) }
  }

  /** Notes that a relay its owner runs is to move. It is only seen while it runs. */
  async prepareMove(config: string): Promise<void> {
    const { entry } = await this.toMove(config)
    if (entry.managed) return
    await this.checkMove(config, entry)
    const { error: _last, ...rest } = entry
    await setRecord<Moved>(this.orca, MOVES, config, { ...rest, state: 'waiting' })
    this.notify()
  }

  async cancelMove(config: string): Promise<void> {
    if ((await this.moves())[config]?.state === 'waiting') await setRecord(this.orca, MOVES, config, null)
    this.notify()
  }

  async move(config: string): Promise<void> {
    const { entry, live } = await this.toMove(config)
    if (!entry.managed && live) throw new RelayError(`Stop ${entry.bot}’s relay first, and whatever starts it.`, 'conflict')
    if (!entry.managed && !(await deps.sys.portFree(entry.port))) throw new RelayError(`Another program uses port ${entry.port} of this relay.`, 'conflict')
    await this.recover()
    await this.sharedRelay(entry.managed?.mode ?? 'service')
    await this.checkMove(config, entry)
    this.cancelModel(entry.botId)
    await this.toolSettled(entry.botId)
    await moveIn(this.moveTools(), config, entry).finally(() => this.notify())
    this.orca.log(`moved the relay of bot ${entry.botId} into the shared one`)
  }

  /** Whose move this is; one made elsewhere is known by the relay only. */
  async moveEntry(config: string): Promise<Moved> {
    const kept = (await this.moves())[config]
    if (kept && kept.state !== 'waiting') return kept
    const move = moveOf(deps.sys, await this.moveTools().relayMoves(), config)
    if (!move) throw new RelayError('This move is not there any more.', 'conflict')
    return { botId: move.bot, bot: (await this.named(move.bot)).name, state: 'moved', port: move.oldPort ?? 0 }
  }

  async undoMove(config: string): Promise<string[]> {
    const entry = await this.moveEntry(config)
    await this.toolSettled(entry.botId)
    try {
      if (entry.state === 'moved') return await moveOut(this.moveTools(), config, entry)
      await settleMove({ ...this.moveTools(), waitMs: 5000 }, config, entry)
      return []
    } finally {
      this.notify()
    }
  }

  async closeOldAddress(config: string): Promise<void> {
    const { url, token } = await this.running(SHARED)
    const move = moveOf(deps.sys, (await connectors(deps.sys.fetch, url, token)).moves, config)
    if (move) await closeOldAddress(deps.sys.fetch, url, token, move.id)
    this.notify()
  }

  /** Finishes the moves Orca was closed in the middle of, or takes them back. */
  async settleMoves(): Promise<void> {
    for (const [config, { botId, state }] of Object.entries(await this.moves())) {
      if (state !== 'moving' && state !== 'undoing') continue
      await alone(() => oneAtATime(botId, () => oneAtATime(SHARED, async () => {
        const now = (await this.moves())[config]
        if (now && now.state === state) await settleMove(this.moveTools(), config, now)
      }))).catch((err) => this.orca.log(`the move of bot ${botId} is not settled: ${message(err)}`))
      this.notify()
    }
  }

  /** Takes a bot out of the relay for several. `botGone`: Orca does not have it any more. */
  async removeFromShared(botId: string, keepWebhook: boolean, expected: { expectedHookId?: string | null; alsoDelete?: string[] } = {}, botGone = false): Promise<string | null> {
    await this.recover()
    await this.nothingMoves()
    const reach = await this.running(SHARED)
    if (!reach.instance?.bots?.some((b) => b.id === botId)) throw new RelayError('This bot is not in the shared relay any more.', 'conflict')
    const { instance } = reach
    const hooks = await this.webhooksOf(instance) ?? webhooksOfConfig(instance.configFile ? await deps.sys.readText(instance.configFile).catch(() => '[') : '[') ?? []
    this.removing.add(botId)
    try {
      await this.toolSettled(botId)
      const notice = await removeSharedBot({
        sys: deps.sys, botId, hook: hooks.find((h) => h.id === botId) ?? null, keepWebhook, ...expected, botGone,
        ownConfig: instance.configFile,
        siblings: hooks.filter((h) => h.id !== botId),
        others: (await instances(deps.sys)).filter((i) => i.url !== reach.url),
        otherConfigs: await this.otherConfigs(SHARED),
        webhooksOf: (relay) => this.webhooksOf(relay),
        drop: () => removeBot(deps.sys.fetch, reach.url, reach.token, botId)
      })
      return [notice, ...await dropMoved(this.moveTools(), botId)].filter(Boolean).join(' ') || null
    } finally {
      this.removing.delete(botId)
    }
  }

  /** Which of the bots Orca still has. What that means for a relay is decided below. */
  private bots: BotWatch
  /** Relays of deleted bots that hold messages stopping them would send. */
  private waiting = new Set<string>()
  private checkingBots: Promise<void> | null = null
  private closing = false

  /** Looks for the bots of the plugin's relays, and removes the relay of one that was deleted. */
  checkBots(edit: OneRelayEdit): Promise<void> {
    this.checkingBots ??= this.lookForBots(edit)
      .catch((err) => this.orca.log(`could not look for the bots of the relays: ${message(err)}`))
      .finally(() => { this.checkingBots = null })
    return this.checkingBots
  }

  private async lookForBots(edit: OneRelayEdit): Promise<void> {
    const managed = await this.managed()
    const { [SHARED]: shared, ...own } = managed
    // Only of a relay the plugin set up, as for the others.
    const ofShared = shared ? await this.botsOfShared(await instances(deps.sys), managed) : []
    const ids = [...new Set([...Object.keys(own), ...ofShared.map((b) => b.id)])]
    const before = JSON.stringify(ids.map((id) => this.bots.standing(id)))
    for (const [botId, standing] of await this.bots.look(ids, deps.now())) {
      if (standing !== 'gone') this.waiting.delete(botId)
      if (standing === 'here') await this.found(botId)
      if (standing === 'gone') {
        await edit(botId, () => this.cleanUp(botId)).catch((err) =>
          this.orca.log(`did not remove the relay of the deleted bot ${botId}: ${message(err)}`))
      }
    }
    if (JSON.stringify(ids.map((id) => this.bots.standing(id))) !== before) this.notify()
  }

  /** Orca has this bot (again). */
  private async found(botId: string): Promise<void> {
    const { [botId]: m, [SHARED]: shared } = await this.managed()
    if (shared?.cleanup?.[botId]) {
      await this.noteCleanup(botId, null)
      this.notify()
    }
    if (!m?.cleanupError) return
    await this.changeManaged(botId, ({ cleanupError: _over, ...rest }) => rest)
    this.notify()
  }

  /** What is known of removing a deleted bot from the relay for several (null: nothing any more). */
  private async noteCleanup(botId: string, error: string | null): Promise<void> {
    await this.changeManaged(SHARED, ({ cleanup: before, ...rest }) => {
      const { [botId]: _before, ...others } = before ?? {}
      const cleanup = error === null ? others : { ...others, [botId]: error }
      return { ...rest, ...(Object.keys(cleanup).length ? { cleanup } : {}) }
    })
  }

  /** Whether the relay for several has this bot, and the bot has none of its own. */
  private async inShared(botId: string): Promise<boolean> {
    return (await this.keyOf(botId)) === SHARED
  }

  /** Takes a bot Orca does not have out of the relay for several. That relay is never stopped for
   *  it: the relay drops the bot and what waits for it, and everything else goes on. */
  dropFromShared(botId: string): Promise<string | null> {
    return oneAtATime(SHARED, () => this.drop(botId))
  }

  private async drop(botId: string): Promise<string | null> {
    try {
      const notice = await this.removeFromShared(botId, true, undefined, true)
      await this.noteCleanup(botId, null)
      this.bots.forget(botId)
      this.orca.log(`took bot ${botId}, which Orca does not have any more, out of the shared relay${notice ? `. ${notice}` : ''}`)
      return notice
    } catch (err) {
      await this.noteCleanup(botId, message(err))
      throw err
    } finally {
      this.notify()
    }
  }

  /** Whether something may be removed now without being asked to. What is under way, or a move that
   *  has not finished, is no failure: the next look comes. */
  private async free(key: string): Promise<boolean> {
    return !changingRelay.has(EVERY) && !changingRelay.has(key) && !this.updates && this.nothingMoves().then(() => true, () => false)
  }

  /** Removes the relay of a deleted bot, once: after a failure the owner decides. */
  private async cleanUp(botId: string): Promise<void> {
    const { [botId]: m, [SHARED]: shared } = await this.managed()
    if (!m && shared) {
      if (shared.cleanup?.[botId] || this.closing || !(await this.inShared(botId))) return
      // Stopped, it sends nothing for this bot: the next look after its start takes the bot out.
      if (!(await this.runningAs(shared))) return
      if ((await this.bots.now(botId)) === 'gone' && !this.closing && (await this.free(SHARED))) await alone(() => this.dropFromShared(botId))
      return
    }
    if (!m || m.cleanupError || this.closing) return
    const sends = await this.sendsWhenStopped(botId, m)
    if (sends === undefined || sends === 0) {
      // Removing another one may have taken a while: the bot can be back since the last look.
      if ((await this.bots.now(botId)) === 'gone' && !this.closing && (await this.free(SHARED))) await alone(() => this.removeWithoutBot(botId, m))
    } else if (!this.waiting.has(botId)) {
      this.waiting.add(botId)
      this.notify()
    }
  }

  /** Removes a relay whose bot Orca does not have, on this computer only. */
  async removeWithoutBot(botId: string, m: Managed): Promise<string | null> {
    const { cleanupError: _before, ...rest } = m
    try {
      const notice = await this.remove(botId, rest, true, undefined, true)
      this.waiting.delete(botId)
      this.bots.forget(botId)
      this.orca.log(`removed the relay of bot ${botId} (${m.instance}), which Orca does not have any more${notice ? `. ${notice}` : ''}`)
      return notice
    } catch (err) {
      await this.changeManaged(botId, (now) => ({ ...now, cleanupError: message(err) }))
      throw err
    } finally {
      this.notify()
    }
  }

  /** How many waiting messages stopping this relay sends to its webhook (null: not known), or
   *  undefined when stopping sends none: it does not run, or it is the worker's own to end. */
  private async sendsWhenStopped(botId: string, m: Managed): Promise<number | null | undefined> {
    const live = await this.runningAs(m)
    if (!live || this.supervised(botId, live)) return undefined
    return connectors(deps.sys.fetch, live.url, live.token).then((info) => info.pending.buffered, () => null)
  }

  /** The relays whose bot Orca does not have, for the owner to remove. */
  private async left(managed: Record<string, Managed>): Promise<LeftRelay[]> {
    const left: LeftRelay[] = []
    const { [SHARED]: shared, ...own } = managed
    if (shared) {
      for (const { id, name } of await this.botsOfShared(await instances(deps.sys), { [SHARED]: shared })) {
        const error = shared.cleanup?.[id]
        if (!own[id] && (error || this.bots.standing(id) === 'unlisted')) {
          left.push({ botId: id, bot: name, why: error ? 'failed' : 'unlisted', mode: shared.mode, shared: true, ...(error ? { error } : {}) })
        }
      }
    }
    for (const [botId, m] of Object.entries(own)) {
      const why = this.leftWhy(botId, m)
      if (!why) continue
      const sends = await this.sendsWhenStopped(botId, m)
      left.push({ botId, bot: m.botName ?? botId, why, mode: m.mode, ...(m.cleanupError ? { error: m.cleanupError } : {}), ...(sends === undefined ? {} : { sends }) })
    }
    return left
  }

  private leftWhy(botId: string, m: Managed): LeftRelay['why'] | null {
    if (m.cleanupError) return 'failed'
    if (this.bots.standing(botId) === 'unlisted') return 'unlisted'
    // Any other of a deleted bot is about to be removed by itself.
    return this.waiting.has(botId) ? 'waiting' : null
  }

  /** Removes one of `left` by hand, unless Orca has its bot after all. */
  async removeLeft(botId: string, fromShared?: boolean): Promise<string | null> {
    const { [botId]: m, [SHARED]: shared } = await this.managed()
    const inShared = !m && !!shared && (await this.inShared(botId))
    if (!m && !inShared) throw new RelayError(shared ? 'This bot is not in a relay any more.' : 'This relay is already removed.', 'conflict')
    // The confirmation says other things for each.
    if (fromShared !== undefined && fromShared !== inShared) throw new RelayError('This bot is in another relay now, so nothing was removed. Look at it again, then confirm.', 'conflict')
    await this.nothingMoves()
    if (inShared ? !shared.cleanup?.[botId] && this.bots.standing(botId) !== 'unlisted' : !this.leftWhy(botId, m)) throw new RelayError('Orca has the bot of this relay: remove the relay on the Relay tab.', 'conflict')
    const where = await this.bots.now(botId)
    if (where === 'here') {
      this.waiting.delete(botId)
      await this.found(botId)
      this.notify()
      throw new RelayError('Orca lists the bot of this relay again. Nothing was removed.', 'conflict')
    }
    if (where === 'unknown') throw new RelayError('Orca did not list its bots, so nothing was removed. Try again in a moment.')
    return inShared ? this.dropFromShared(botId) : this.removeWithoutBot(botId, m)
  }

  async stopAll(): Promise<void> {
    this.closing = true
    for (const job of this.modelJobs.values()) job.abort.abort()
    for (const botId of this.following.keys()) this.stopFollowing(botId)
    await this.supervisor.stopAll()
  }

  /** The status bar: how many bots' relays run, and whether a channel has a problem. */
  async refreshStatus(): Promise<void> {
    const live = (await instances(deps.sys)).filter((i) => i.orcaBotId || i.bots)
    const relays: BotRelay[] = []
    for (const inst of live) {
      try {
        const info = await connectors(deps.sys.fetch, inst.url, inst.token)
        relays.push(...relayHealth(shownRelay(info, inst.orcaBotId ?? ''), !!inst.bots))
      } catch {
        relays.push(...(inst.bots?.map((b) => b.name) ?? [inst.botName]).map((bot) => ({ bot, state: 'not answering' as const, ...(inst.bots ? { shared: true } : {}) })))
      }
    }
    for (const [botId, m] of Object.entries((await this.managedToShow()).managed)) {
      if (live.some((i) => samePath(i.configFile, m.configFile))) continue
      if (botId === SHARED) {
        for (const { name } of await sharedBots(deps.sys)) relays.push({ bot: name, state: m.stopped ? 'stopped' : 'not starting', shared: true })
        continue
      }
      relays.push({ bot: m.botName ?? botId, state: this.leftWhy(botId, m) ? 'no bot' : m.stopped ? 'stopped' : 'not starting' })
    }
    try {
      await this.orca.host.call('statusBar.update', { id: STATUS_ITEM, ...statusItem(relays) })
    } catch {
      // Not in the desktop app.
    }
  }

  /** Waits until the bot's relay wrote its discovery file (a start takes a few seconds). */
  async waitForLocal(botId: string): Promise<void> {
    for (let waited = 0; waited < deps.localWaitMs; waited += 500) {
      if ((await instances(deps.sys)).some((i) => i.orcaBotId === botId)) return
      await deps.sys.sleep(500)
    }
  }

  async waitForManaged(botId: string, m: Managed): Promise<void> {
    for (let waited = 0; waited < deps.localWaitMs; waited += 500) {
      const live = (await instances(deps.sys)).some((i) => isRelay(i, botId) &&
        i.url === `http://127.0.0.1:${m.port}` && samePath(i.configFile, m.configFile))
      if (live) return
      await deps.sys.sleep(500)
    }
    throw new RelayError('The managed relay did not answer on its configured port.', 'conflict')
  }

  /** The panel updates only the exact process it currently runs, with a known rollback binary. */
  async upgradeTarget(botId: string) {
    const bot = botId === SHARED ? await this.owner(botId) : await this.named(botId)
    const managed = (await this.managed())[bot.id]
    const reach = await this.reach(botId)
    const instance = reach?.instance
    // The one for several can be updated at logon too: its record names the program its service runs.
    const service = botId === SHARED && managed?.mode === 'service' && !managed.needsServiceInstall
    const binary = service ? await this.binary(managed) : this.supervisor.binaryFor(bot.id, instance?.pid ?? 0)
    if (!managed || (managed.mode !== 'orca' && !service) || !instance || !binary ||
        instance.url !== `http://127.0.0.1:${managed.port}` || !samePath(managed.configFile, instance.configFile)) {
      throw new RelayError('Update this relay with the service or installer that runs it.', 'conflict')
    }
    const { dataDir } = this.removalPaths(managed)
    const running = await connectors(deps.sys.fetch, instance.url, instance.token).catch((err) => {
      if (err instanceof RelayError && err.httpStatus === 404 && instance.version) return { version: instance.version }
      throw err
    })
    return { bot, managed, instance, binary, dataDir, running }
  }

  async verifyUpgrade(botId: string, original: string, managed: Managed & { binary: string }, version?: string) {
    for (let elapsed = 0; elapsed < deps.localWaitMs; elapsed += 500) {
      const current = (await instances(deps.sys)).find((i) => i.orcaBotId === botId && i.url === `http://127.0.0.1:${managed.port}` &&
        samePath(i.configFile, managed.configFile) && i.token !== original &&
        samePath(this.supervisor.binaryFor(botId, i.pid), managed.binary))
      if (current) {
        if (!version) return true
        const info = await connectors(deps.sys.fetch, current.url, current.token).catch(() => null)
        if (info?.version === version && info.transcription) return true
      }
      await deps.sys.sleep(500)
    }
    return false
  }

  async upgrade(botId: string, version: string, running: string): Promise<View> {
    const initial = await this.upgradeTarget(botId)
    const archive = await relayUpgradeRelease(deps.sys, initial.running.version, await pluginVersion(), isLocalBuild(initial.running))
    if (initial.running.version !== running || archive?.version !== version) {
      throw new RelayError('The relay or release changed. Check for an update again.', 'conflict')
    }
    const binary = await stageRelayUpgrade(deps.sys, archive, initial.dataDir)
    return this.replaceRelay(initial, { binary, version })
  }

  private async confirmUpgradeTarget(initial: Awaited<ReturnType<Relays['upgradeTarget']>>) {
    const current = await this.upgradeTarget(initial.bot.id)
    if (current.instance.token !== initial.instance.token || current.instance.pid !== initial.instance.pid ||
        !samePath(current.binary, initial.binary)) {
      throw new RelayError('The running relay changed. Review the update again.', 'conflict')
    }
  }

  async useLocalBuild(initial: Awaited<ReturnType<Relays['upgradeTarget']>>, approved: LocalRelayBuild, signal: AbortSignal): Promise<View> {
    const check = async () => {
      await this.confirmUpgradeTarget(initial)
      signal.throwIfAborted()
    }
    await check()
    const staged = await stageLocalRelay(deps.sys, approved, initial.dataDir, initial.binary, check)
    return this.replaceRelay(initial, staged, signal)
  }

  private async replaceRelay(
    initial: Awaited<ReturnType<Relays['upgradeTarget']>>,
    { binary, version, sha256 }: { binary: string; version: string; sha256?: string },
    signal?: AbortSignal
  ): Promise<View> {
    const botId = initial.bot.id
    const discard = () => deps.sys.remove(pathsOf(deps.sys).dirname(binary)).catch(() => undefined)
    const { binarySha256: _previousDigest, ...settings } = initial.managed
    const next = { ...settings, binary, binaryVersion: version, ...(sha256 ? { binarySha256: sha256 } : {}) }
    let stopping = false
    try {
      await this.confirmUpgradeTarget(initial)
      signal?.throwIfAborted()
      if (botId === SHARED) {
        await this.nothingMoves()
        this.updates = true
        this.notify()
        await updateShared(this.updateTools(), initial.managed, { binary: initial.binary, binaryVersion: initial.managed.binaryVersion ?? initial.running.version, ...(initial.managed.binarySha256 ? { binarySha256: initial.managed.binarySha256 } : {}) },
          { binary, binaryVersion: version, ...(sha256 ? { binarySha256: sha256 } : {}) })
          .catch(async (err) => {
            // Kept for a panel that was closed, or that did not get this answer in time.
            await this.changeManaged(SHARED, (now) => ({ ...now, updateError: message(err) }))
            throw err
          })
          .finally(() => {
            this.updates = false
            this.notify()
          })
        return this.view()
      }
      stopping = true
      await this.supervisor.stop(botId, 5000)
      if (!(await deps.sys.portFree(next.port))) throw new RelayError('The relay did not release its port.')
      await this.start(botId, next)
      if (!(await this.verifyUpgrade(botId, initial.instance.token, next, version))) {
        throw new RelayError('The updated relay did not reconnect with the expected capabilities.')
      }
      await this.saveManaged(botId, next)
    } catch (error) {
      if (!stopping) {
        await discard()
        throw error
      }
      await this.supervisor.stop(botId, 5000)
      try {
        const previous = { ...initial.managed, binary: initial.binary }
        await this.start(botId, previous)
        if (!(await this.verifyUpgrade(botId, initial.instance.token, previous))) {
          throw new RelayError('The previous relay did not reconnect.')
        }
        await discard()
      } catch {
        throw new RelayError('The update failed and the previous relay did not reconnect. Check Service before trying again.')
      }
      throw new RelayError(`${message(error)} The previous relay is running again.`)
    }
    this.notify()
    return this.view()
  }

  /** What an update of the relay for several needs of this worker. */
  private updateTools() {
    return {
      sys: deps.sys, waitMs: deps.updateWaitMs,
      save: (m: Managed) => this.saveManaged(SHARED, m),
      start: (m: Managed) => this.start(SHARED, m),
      stop: (m: Managed) => (m.mode === 'orca' ? this.supervisor.stop(SHARED, 5000) : this.stop(SHARED, m)),
      running: (m: Managed) => this.runningAs(m),
      info: (relay: Instance) => connectors(deps.sys.fetch, relay.url, relay.token)
    }
  }

  /** Settles an update of the relay for several that Orca was closed in the middle of. */
  async recover(): Promise<void> {
    if (this.updates) throw new RelayError('The shared relay is being updated. Try again in a moment.', 'conflict')
    const m = (await this.managed())[SHARED]
    if (!m?.updating) return
    this.updates = true
    try {
      const said = await recoverUpdate(this.updateTools(), m)
      this.orca.log(said.note)
      if (said.back) await this.changeManaged(SHARED, (now) => ({ ...now, updateError: 'Orca was closed during the update, so it was taken back, and the previous version runs again.' }))
    } finally {
      this.updates = false
      this.notify()
    }
  }

  /** An update of the relay for several is under way in this worker. */
  private updates = false

  /** Waits for a relay to answer again after an edit restarted it. */
  async restarted(reach: Reach): Promise<void> {
    if (reach.kind === 'remote') {
      await waitForRestart(deps.sys.fetch, reach.url, reach.token, deps.restartWait)
      return
    }
    // A local relay comes back with a new session token in a new discovery file.
    for (let waited = 0; waited < deps.localWaitMs; waited += 250) {
      await deps.sys.sleep(250)
      const now = (await instances(deps.sys)).find((i) => i.url === reach.url)
      if (now && now.token !== reach.token) return
    }
  }

  /** Runs an edit on a relay, then waits for the relay when it restarts (`run` answers false when
   *  it does not). */
  async edited(key: string, run: (url: string, token: string) => Promise<boolean | void>): Promise<View> {
    const reach = await this.running(key)
    if ((await run(reach.url, reach.token)) !== false) await this.restarted(reach)
    this.notify()
    return this.view()
  }

  async running(key: string): Promise<Reach> {
    const reach = await this.reach(key)
    if (!reach) throw new RelayError(key === SHARED ? 'The relay is not running.' : 'This bot has no running relay.', 'conflict')
    return reach
  }

  /** Refuses a change made on a connection that is not as the panel showed it any more. */
  async unchanged(reach: Reach, id: string, seen: string | undefined): Promise<void> {
    if (seen === undefined) return
    const now = (await connectors(deps.sys.fetch, reach.url, reach.token)).connectors.find((c) => c.id === id)
    if (!now || seenOf(now) !== seen) {
      throw new RelayError('This connection was changed somewhere else meanwhile, so nothing was saved. Look at it again, then repeat your change.', 'conflict')
    }
  }

  /** A relay on this computer: only there are connectors of the owner's own added. */
  async localRelay(key: string): Promise<Reach> {
    const reach = await this.reach(key)
    if (reach?.kind !== 'local') {
      throw new RelayError("A connector of your own is added and set up on the relay's computer.", 'conflict')
    }
    return reach
  }

  async localTranscription(key: string) {
    const reach = await this.reach(key)
    if (reach?.kind !== 'local') {
      throw new RelayError('Manage model files on the machine running this bot’s relay.', 'conflict')
    }
    const { bots, editable } = shownRelay(await connectors(deps.sys.fetch, reach.url, reach.token), key)
    // The programs and the model are the same for every bot of a relay.
    const transcription = bots.find((b) => b.transcription)?.transcription
    if (!transcription) {
      throw new RelayError(key === SHARED ? 'No bot of this relay runs, so it cannot say what it transcribes with.' : 'Update this relay to manage transcription.', 'conflict')
    }
    return { transcription, editable, instance: reach.instance }
  }

  /** Bots whose relay tool was checked in this worker's life, with the programs it was checked for. */
  private toolsChecked = new Map<string, string>()

  /**
   * Registers the bot's relay tools (orca-relay mcp) as one of the bot's own MCP servers. The
   * shared or managed program serves it when it advertises exact bot ID matching.
   */
  async ensureTool(botId: string, instance?: Instance): Promise<void> {
    const { managed: all } = await this.managedToShow()
    const relay = all[botId] ? botId : SHARED
    const managed = all[relay]
    const running = instance ? this.supervisor.binaryFor(relay, instance.pid ?? 0) : null
    const own = running ?? managed?.binary ?? null
    // Checked once per program pair in this worker's life (and one check at a time).
    const key = `${own ?? ''}|${managed?.binarySha256 ?? ''}`
    if (this.toolsChecked.get(botId) === key || this.toolsChecking.has(botId) || this.removing.has(botId)) return
    // Orca's CLI runs synchronously: after a failure, wait before asking it again.
    if (Date.now() - (this.toolsFailed.get(botId) ?? 0) < 10 * 60_000) return
    this.toolsChecking.add(botId)
    try {
      await this.registerTool(botId, own, managed)
      this.toolsChecked.set(botId, key)
      this.toolsFailed.delete(botId)
    } catch (err) {
      this.toolsFailed.set(botId, Date.now())
      throw err
    } finally {
      this.toolsChecking.delete(botId)
    }
  }

  /** `ensureTool`, whose failure only goes to the log: the bot works without its tool. */
  private giveTool(botId: string, instance?: Instance): void {
    void this.ensureTool(botId, instance).catch((err) => this.orca.log(`could not give bot ${botId} its relay tools: ${message(err)}`))
  }

  private toolsChecking = new Set<string>()
  private toolsFailed = new Map<string, number>()

  private async registerTool(botId: string, own: string | null, managed: Managed | undefined): Promise<void> {
    const shared = await findBinary(deps.sys)
    const supports = async (program: string | null) => {
      if (!program) return false
      if (managed?.binarySha256 && samePath(program, managed.binary) &&
          !(await verifyLocalBinary(deps.sys, program, managed.binarySha256).then(() => true, () => false))) return false
      return !!(await binaryInfo(deps.sys, program))?.mcpExactBot
    }
    const command = shared && await supports(shared) ? toolCommand(shared, botId)
      : own && await supports(own) ? toolCommand(own, botId) : null
    if (!command) return
    const result = await ensureRelayTool(deps.sys, botId, command)
    if (result !== 'present') this.orca.log(`relay tools ${result} for bot ${botId}`)
  }

  /** What an agent needs to finish the setup on this machine: the relay program it can run. */
  async agentContext(botId: string, instance: Instance) {
    const managed = (await this.managed())[botId]
    const program = this.supervisor.binaryFor(botId, instance.pid ?? 0) ?? managed?.binary ?? await findBinary(deps.sys)
    // An approved local build runs only while it still matches its digest.
    const approved = !program || !managed?.binarySha256 || !samePath(program, managed.binary) ||
      await verifyLocalBinary(deps.sys, program, managed.binarySha256).then(() => true, () => false)
    const info = program && approved ? await binaryInfo(deps.sys, program) : null
    return { program: program ?? null, cli: !!info?.transcriptionCli, platform: deps.sys.platform, configFile: instance.configFile ?? null }
  }

  modelDownload(botId: string): ModelDownload {
    return this.modelJobs.get(botId)?.progress ?? { status: 'idle' }
  }

  async downloadModel(botId: string, id: string, directory: string): Promise<ModelDownload> {
    const { editable } = await this.localTranscription(botId)
    if (!editable) throw new RelayError('Model downloads require an editable local relay.', 'conflict')
    const model = WHISPER_MODELS.find((m) => m.id === id)
    if (!model) throw new RelayError('Choose a supported Whisper model.', 'invalid_params')
    if (this.modelDownload(botId).status === 'downloading') {
      throw new RelayError('A model is already downloading for this bot.', 'conflict')
    }
    const job: { progress: ModelDownload; abort: AbortController } = {
      progress: { status: 'downloading', total: model.bytes, received: 0 }, abort: new AbortController()
    }
    this.modelJobs.set(botId, job)
    void downloadWhisperModel(deps.sys, id, directory, job.abort.signal, (received, total) => {
      job.progress = { status: 'downloading', received, total }
    }).then(
      (path) => { job.progress = { status: 'ready', path } },
      (error) => { job.progress = { status: 'error', message: job.abort.signal.aborted ? 'Model download cancelled.' : message(error) } }
    )
    return job.progress
  }

  cancelModel(botId: string): ModelDownload {
    this.modelJobs.get(botId)?.abort.abort()
    return this.modelDownload(botId)
  }

  /** Deletes the webhook automation by the rules of a removal, then clears the relay's saved URL. */
  async deleteBoundWebhook(botId: string, hookId: string): Promise<{ deleted: boolean; notice: string | null }> {
    const { reach, info, part, several } = await this.botRelay(botId)
    if (reach.kind !== 'local') throw new RelayError('Start this bot’s local relay to verify its webhook.', 'conflict')
    if (!part?.webhook || !part.settings) throw new RelayError('This bot does not run in its relay, so its webhook cannot be checked.', 'conflict')
    if (!part.webhook.configured || part.webhook.orcaHookId !== hookId) {
      throw new RelayError('The relay’s webhook changed. Refresh and try again.', 'conflict')
    }
    if (!info.editable || part.settings.envManaged.some((key) => key.startsWith('RELAY_WEBHOOK'))) {
      throw new RelayError('The relay’s webhook settings cannot be cleared from this panel.', 'conflict')
    }
    const step = <T>(work: Promise<T>) => work.catch((err) => {
      throw new RelayError(`Could not delete the webhook automation in Orca: ${message(err).replace(/[.!]?$/, '.')} The saved URL was kept. Try again.`, 'conflict')
    })
    const { automation, notice } = await step(webhookToDelete({
      sys: deps.sys, botId, ownConfig: reach.instance?.configFile ?? null,
      siblings: several ? shownRelay(info, botId).bots.filter((b) => b.id !== botId).map((b) => ({ configured: false, ...b.webhook, bot: b.name })) : [],
      others: (await instances(deps.sys)).filter((i) => i.url !== reach.url),
      otherConfigs: await this.otherConfigs(botId), webhooksOf: (relay) => this.webhooksOf(relay)
    }, hookId))
    if (automation) await step(deleteAutomation(deps.sys, botId, hookId, automation))
    try {
      if (several) await saveBot(deps.sys.fetch, reach.url, reach.token, botId, { clearOrcaHook: hookId })
      else {
        await saveSettings(deps.sys.fetch, reach.url, reach.token, { clearOrcaHook: hookId })
        await this.restarted(reach)
      }
      this.notify()
    } catch {
      throw new RelayError(`${automation ? 'Orca deleted the automation, but the' : 'The'} relay’s saved URL could not be cleared. Clear it again in Settings.`, 'conflict')
    }
    return { deleted: !!automation, notice }
  }
}

let active: Relays | null = null

const EVERY = '*every'

/** The one lock of what adds, moves or removes a relay or a bot, whichever it is: each of these reads
 *  and writes what the plugin knows of the others too, and a removal never runs beside a move. */
const alone = <T>(work: () => Promise<T>): Promise<T> => oneAtATime(EVERY, work)

const changingRelay = new Set<string>()

/** Refuses a change to a relay, or to a bot, while another one is under way. */
async function oneAtATime<T>(key: string, edit: () => Promise<T>): Promise<T> {
  if (changingRelay.has(key)) {
    throw new RelayError(key === EVERY ? 'Another relay is being set up, moved or removed. Try again in a moment.' : 'Another change to this relay is in progress.', 'conflict')
  }
  changingRelay.add(key)
  try {
    return await edit()
  } finally {
    changingRelay.delete(key)
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  const relays = new Relays(orca)
  active = relays
  // Orca refuses an answer that is not plain JSON, when the work is already done.
  const handle = ((name: never, handler: (input: never, context: never) => unknown) =>
    orca.panels.handle(name, (async (input: never, context: never) => plain(await handler(input, context))) as never)) as typeof orca.panels.handle
  const localReviews = new Map<string, {
    offer: LocalRelayBuild
    initial: Awaited<ReturnType<Relays['upgradeTarget']>>
    panel: string
    expires: number
  }>()
  const relayPanel = ({ panel }: PanelRequestContext) => {
    if (panel.surface !== 'panel' || panel.contributionId !== 'relay') {
      throw new RelayError('Review and confirm the local build in Messenger Relay.', 'conflict')
    }
    return panel.id
  }
  // One system file dialog at a time.
  let picking = false
  const pickOnce = async (pick: () => Promise<string | null | undefined>) => {
    if (picking) throw new RelayError('A file dialog is already open.', 'conflict')
    picking = true
    try {
      const path = await pick()
      return { path: path ?? null, supported: path !== undefined }
    } finally {
      picking = false
    }
  }
  let creation = Promise.resolve()
  const oneRelayEdit = oneAtATime
  changingRelay.clear()
  const managedOf = async (botId: string, what: string) => {
    if (botId === SHARED) await relays.recover()
    const m = (await relays.managed())[botId]
    if (!m) throw new RelayError(`Only a relay this panel set up can be ${what} here.`, 'conflict')
    if (what === 'removed') return m
    if (botId === SHARED && m.removal && !(await deps.sys.exists(m.configFile))) {
      throw new RelayError('Its settings are deleted already: remove the shared relay again to finish.', 'conflict')
    }
    // Using the relay again ends a removal that stopped halfway: what it settled no longer holds.
    const { removal: _halfway, ...rest } = m
    return rest
  }

  handle('relay.view', () => relays.view())

  // In line with new relays and with removing the program.
  handle('relay.install', ({ relay: botId = '' }) => oneRelayEdit(botId, () => {
    const install = creation.then(() => alone(async () => {
      const live = await instances(deps.sys)
      const managed = await relays.managed()
      const m = managed[botId]
      const missing = await relays.programMissing(m)
      // With its program there, a relay is updated, not installed over. A missing one takes the
      // place of nothing: a release goes into a folder of its own, next to those of other relays.
      const present = missing ? null : await findBinary(deps.sys)
      const presentVersion = present ? await binaryVersion(deps.sys, present) : null
      if (!missing && (live.length || Object.keys(managed).length)) {
        if (presentVersion && !olderVersion(presentVersion, await pluginVersion())) {
          throw new RelayError('Use Update relay on the Relay tab: the program for new relays is already there.', 'conflict')
        }
        // The new program is for new relays: those that are there keep the one they run.
        for (const [id, other] of Object.entries(managed)) {
          if (!other.binary && present) await relays.changeManaged(id, (now) => now.binary ? now : { ...now, binary: present, ...(presentVersion ? { binaryVersion: presentVersion } : {}) })
        }
      }
      // A logon service holds the path of the program it was registered with, so the next Start
      // registers it again: this bot's, and those of others that ran the missing shared program.
      if (missing) {
        for (const [id, other] of Object.entries(managed)) {
          if (other.mode === 'service' && (id === botId || !other.binary)) await relays.changeManaged(id, (now) => ({ ...now, needsServiceInstall: true }))
        }
      }
      const version = await pluginVersion()
      const shared = missing && m?.binary ? await findBinary(deps.sys) : null
      const found = shared ? await binaryVersion(deps.sys, shared) : null
      if (!found || olderVersion(found, version)) {
        if (!supportsPanelRelease(version)) {
          throw new RelayError('No matching production release is published for this panel build.')
        }
        await installBinary(deps.sys, version)
      }
      await orca.storage.set(REMOVING_PROGRAM, false)
      if (missing && m?.binary) {
        // Its own program is gone: from now on it runs the installed one.
        await relays.changeManaged(botId, ({ binary: _binary, binaryVersion: _version, binarySha256: _digest, ...rest }) =>
          ({ ...rest, ...(rest.mode === 'service' ? { needsServiceInstall: true } : {}) }))
      }
      relays.notify()
      return relays.view()
    }))
    creation = install.then(() => undefined, () => undefined)
    return install
  }))

  handle('relay.removeProgram', () => {
    // In line with new relays: one must not be set up while its program goes.
    const removal = creation.then(() => alone(async () => {
      await relays.nothingMoves()
      if (Object.keys(await relays.managed()).length || (await instances(deps.sys)).length) {
        throw new RelayError('Remove or stop the relays on this computer first: they run this program.', 'conflict')
      }
      // Until it is done the panel keeps offering it, also with half of the programs gone.
      await orca.storage.set(REMOVING_PROGRAM, true)
      await removePrograms(deps.sys).finally(() => relays.notify())
      await orca.storage.set(REMOVING_PROGRAM, false)
      relays.notify()
      return relays.view()
    }))
    creation = removal.then(() => undefined, () => undefined)
    return removal
  })

  handle('relay.checkUpgrade', async ({ relay: botId }) => {
    const { running } = await relays.upgradeTarget(botId)
    const release = await relayUpgradeRelease(deps.sys, running.version, await pluginVersion(), isLocalBuild(running))
    return release ? { version: release.version, running: running.version } : null
  })
  /** The answer of an update, or what the panel shows meanwhile when it takes too long for one. */
  const inTime = <T extends View>(key: string, work: Promise<T>): Promise<T | View> => {
    if (key !== SHARED) return work
    let timer: ReturnType<typeof setTimeout>
    const late = new Promise<View>((resolve, reject) => { timer = setTimeout(() => relays.view().then(resolve, reject), deps.answerMs) })
    return Promise.race([work, late]).finally(() => clearTimeout(timer))
  }
  handle('relay.upgrade', ({ relay: botId, version, running }) =>
    inTime(botId, oneRelayEdit(botId, () => relays.upgrade(botId, version, running))))

  handle('relay.reviewLocalBuild', async ({ relay: botId, path }, context) => {
    const panel = relayPanel(context)
    const initial = await relays.upgradeTarget(botId)
    const file = await inspectLocalRelay(deps.sys, path)
    context.signal.throwIfAborted()
    const offer = { ...file, reviewId: randomUUID() }
    localReviews.set(botId, { offer, initial, panel, expires: Date.now() + 5 * 60_000 })
    return offer
  })

  handle('relay.pickLocalBuild', async ({ relay: botId }, context) => {
    relayPanel(context)
    await relays.upgradeTarget(botId)
    return pickOnce(() => deps.sys.pickFile('relay', context.signal))
  })

  handle('relay.useLocalBuild', ({ relay: botId, reviewId, trusted }, context) => inTime(botId, oneRelayEdit(botId, async () => {
    const panel = relayPanel(context)
    const reviewed = localReviews.get(botId)
    if (trusted !== true || !reviewed || reviewed.panel !== panel || reviewed.offer.reviewId !== reviewId ||
        reviewed.expires <= Date.now()) {
      throw new RelayError('Review the local executable and confirm that you trust it.', 'conflict')
    }
    localReviews.delete(botId)
    return relays.useLocalBuild(reviewed.initial, reviewed.offer, context.signal)
  })))

  handle('relay.create', ({ botId, mode }) => oneRelayEdit(botId, () => {
    const create = creation.then(() => alone(async () => {
      const { bot, home } = await relays.botHere(botId)
      if (!home) throw new RelayError('Orca does not show the folder of this bot. Open the bot in Orca, then try again.', 'conflict')
      const key = await relays.keyOf(botId)
      if (key === SHARED || (await relays.reach(key)) || (await relays.managed())[bot.id]) {
        throw new RelayError('This bot already has a relay.', 'conflict')
      }
      await relays.notMoving(bot.id)
      if (mode !== 'orca' && mode !== 'service') throw new RelayError('Unknown way to run the relay.', 'invalid_params')
      await relays.recover()
      await oneAtATime(SHARED, () => relays.addToShared(bot, home, mode))
      relays.notify()
      return relays.view()
    }))
    creation = create.then(() => undefined, () => undefined)
    return create
  }))

  handle('relay.pair', async ({ botId, url }) => {
    const { bot } = await relays.botHere(botId)
    await relays.notMoving(bot.id)
    const inst = (await instances(deps.sys)).find((i) => i.url === url && !i.bots)
    if (!inst) throw new RelayError('That relay is not running any more.', 'conflict')
    if (inst.orcaBotId && inst.orcaBotId !== bot.id) throw new RelayError('That relay serves another bot.', 'conflict')
    await saveSettings(deps.sys.fetch, inst.url, inst.token, { orcaBotId: bot.id, botName: bot.name })
    await relays.waitForLocal(bot.id)
    relays.notify()
    return relays.view()
  })

  handle('relay.linkRemote', ({ botId, url, token }) => oneRelayEdit(botId, async () => {
    const { bot } = await relays.botHere(botId)
    await relays.notMoving(bot.id)
    const base = relayUrl(url)
    const secret = checkToken(token)
    // Only a relay that accepts the token is linked.
    const { bots } = await connectors(deps.sys.fetch, base, secret)
    if (bots && !bots.some((b) => b.id === botId)) throw new RelayError(`That relay does not have ${bot.name}: add it there first.`, 'conflict')
    const previous = (await record<RemoteLink>(orca, REMOTE))[botId]
    const link = { url: base, id: randomUUID() }
    await orca.secrets.set(tokenKey(botId, link), secret)
    try {
      await setRecord(orca, REMOTE, botId, link)
    } catch (err) {
      const saved = await record<RemoteLink>(orca, REMOTE).catch(() => null)
      if (saved && saved[botId]?.id !== link.id) await orca.secrets.delete(tokenKey(botId, link)).catch(() => undefined)
      throw err
    }
    relays.stopFollowing(botId)
    if (previous) await orca.secrets.delete(tokenKey(botId, previous)).catch(() => undefined)
    orca.log(`linked a remote relay to bot ${bot.id}`)
    return relays.view()
  }))

  handle('relay.unlink', ({ relay: botId }) => oneRelayEdit(botId, async () => {
    if (botId === SHARED) throw new RelayError('Remove its bots one by one instead.', 'conflict')
    const bot = await relays.named(botId)
    if ((await relays.managed())[bot.id]) {
      throw new RelayError('This panel set this relay up for the bot: stop it instead.', 'conflict')
    }
    const reach = await relays.reach(botId)
    if (reach?.kind === 'local') {
      await saveSettings(deps.sys.fetch, reach.url, reach.token, { orcaBotId: '' })
      await relays.restarted(reach)
    }
    const previous = (await record<RemoteLink>(orca, REMOTE))[botId]
    await setRecord(orca, REMOTE, botId, null)
    relays.stopFollowing(botId)
    if (previous) await orca.secrets.delete(tokenKey(botId, previous)).catch(() => undefined)
    relays.notify()
    return relays.view()
  }))

  handle('relay.setMode', ({ relay: botId, mode }) => oneRelayEdit(botId, async () => {
    const bot = await relays.owner(botId)
    const m = await managedOf(bot.id, 'switched')
    const { serviceLeft, ...plain } = m
    // The same mode again only repairs its logon service: one left behind, or one that is missing.
    const live = await relays.runningAs(m)
    if (m.mode === mode && !(mode === 'orca' ? serviceLeft : m.needsServiceInstall && live)) return relays.view()
    const save = (next: Managed) => relays.saveManaged(bot.id, next)
    const bin = await relays.binary(m)
    await verifyManagedRelay(deps.sys, bin, botId, m)
    if (m.mode === mode && mode === 'service') {
      await relays.stop(bot.id, m)
      const still = await relays.runningAs(m)
      if (still && !(await stopRunning(deps.sys, still, m.port))) {
        throw new RelayError('The relay did not stop, so its logon service was not set up. End orca-relay, then press Start.', 'conflict')
      }
      await relays.start(bot.id, plain)
      await relays.waitForManaged(bot.id, plain)
      await save({ ...plain, stopped: false, needsServiceInstall: false })
      relays.notify()
      return relays.view()
    }
    if (m.mode === mode) {
      // The service an earlier switch left behind goes, with what it runs.
      await uninstallService(deps.sys, bin, m)
      if (!relays.supervised(botId, await relays.runningAs(m))) {
        await relays.stop(bot.id, m)
        if (!m.stopped) {
          await relays.start(bot.id, plain)
          await relays.waitForManaged(bot.id, plain)
        }
      }
      await save(plain)
      relays.notify()
      return relays.view()
    }
    await relays.stop(bot.id, m)
    const next: Managed = { ...plain, mode, botName: bot.name, stopped: false, needsServiceInstall: mode === 'service' }
    let removedPreviousService = false
    try {
      if (mode === 'service') {
        // Known before it is registered, should Orca close in the middle.
        await save({ ...m, serviceLeft: true })
        if (serviceLeft) await uninstallService(deps.sys, bin, m).catch(() => undefined)
      }
      await relays.start(bot.id, next)
      await relays.waitForManaged(bot.id, next)
      if (m.mode === 'service') {
        await uninstallService(deps.sys, bin, m)
        removedPreviousService = true
      }
      await save({ ...next, needsServiceInstall: false })
    } catch (err) {
      // Back to how it ran, as far as each step goes.
      const failures: unknown[] = []
      let left = false
      await relays.stop(bot.id, next).catch(() => undefined)
      if (mode === 'service') {
        await uninstallService(deps.sys, bin, next).catch((e) => {
          left = true
          failures.push(e)
        })
      }
      if (!m.stopped) {
        const previous = { ...plain, needsServiceInstall: m.needsServiceInstall || removedPreviousService }
        try {
          await relays.start(bot.id, previous)
          await relays.waitForManaged(bot.id, previous)
        } catch (e) {
          failures.push(e)
          // Not left half started: Start then begins from nothing.
          await relays.stop(bot.id, previous).catch(() => undefined)
        }
      }
      const now = await relays.runningAs(m)
      if (!failures.length && !(m.stopped && now)) {
        await save({ ...plain, ...(removedPreviousService && m.stopped ? { needsServiceInstall: true } : {}) })
        relays.notify()
        throw err
      }
      // What is really there now, not what was asked for or was there before.
      const outside = !!now && !relays.supervised(botId, now)
      // A relay can run on without the logon service that started it.
      const registered = m.mode === 'service' ? !removedPreviousService : left
      const real: Managed = outside
        ? { ...plain, mode: 'service', stopped: false, needsServiceInstall: !registered }
        : { ...plain, stopped: !now, needsServiceInstall: m.mode === 'service', ...(left ? { serviceLeft: true } : {}) }
      await save(real)
      relays.notify()
      for (const e of failures) orca.log(`going back after a failed switch of bot ${bot.id}: ${message(e)}`)
      const state = outside
        ? registered ? 'It runs at logon now.' : 'It still runs, but it is not set up to start at logon: see How it runs.'
        : (now ? 'It runs inside Orca now.' : `It is stopped now: Start runs it ${real.mode === 'service' ? 'at logon' : 'inside Orca'} again.`) +
          (left ? ' Its logon service may still be registered: see How it runs.' : '')
      // Short enough to be read whole in the panel; the rest is in the log.
      const why = message(err).trim()
      throw new RelayError(`Could not switch how the relay runs. ${state} Reason: ${why.length > 120 ? `${why.slice(0, 119)}…` : why.replace(/[.!]?$/, '.')}`, 'conflict')
    }
    relays.notify()
    return relays.view()
  }))

  handle('relay.start', ({ relay: botId }) => oneRelayEdit(botId, async () => {
    const bot = await relays.owner(botId)
    const m = await managedOf(bot.id, 'started')
    await relays.start(bot.id, m)
    await relays.waitForManaged(bot.id, m)
    await relays.saveManaged(bot.id, { ...m, botName: bot.name, stopped: false, needsServiceInstall: false })
    relays.notify()
    return relays.view()
  }).then((view) => {
    if (botId === SHARED) void relays.settleMoves()
    return view
  }))

  handle('relay.stop', ({ relay: botId, seen }) => oneRelayEdit(botId, async () => {
    if (seen) await relays.asShown(botId, seen)
    const bot = botId === SHARED ? await relays.owner(botId) : await relays.named(botId)
    const m = await managedOf(bot.id, 'stopped')
    await relays.stop(bot.id, m)
    await relays.saveManaged(bot.id, { ...m, botName: bot.name, stopped: true })
    relays.notify()
    return relays.view()
  }))

  handle('relay.saveConnector', async (edit: ConnectorEdit): Promise<View> => {
    const { relay, seen, ...rest } = edit
    if (rest.review !== undefined || rest.channel !== undefined || rest.settings) await relays.localRelay(relay)
    await relays.unchanged(await relays.running(relay), rest.id, seen)
    return relays.edited(relay, (url, token) => saveConnector(deps.sys.fetch, url, token, rest))
  })

  handle('relay.turnOn', ({ relay, kind, id }) => {
    if (kind !== 'bots' && kind !== 'connectors') throw new RelayError('Unknown part.', 'invalid_params')
    return relays.edited(relay, (url, token) => turnOn(deps.sys.fetch, url, token, kind, String(id)))
  })

  // Adding a connector of the owner's own. The relay does the reading and the running, with the
  // session token only this computer has; the worker passes on what the owner chose.
  handle('relay.pickConnectorPath', async ({ relay: botId, kind }, context) => {
    await relays.localRelay(botId)
    if (kind !== 'folder' && kind !== 'program') throw new RelayError('Unknown path kind.', 'invalid_params')
    return pickOnce(() => deps.sys.pickFile(kind === 'folder' ? 'connector' : 'program', context.signal))
  })
  handle('relay.reviewConnector', async ({ relay: botId, path, args }) => {
    const { url, token } = await relays.localRelay(botId)
    return reviewConnector(deps.sys.fetch, url, token, String(path ?? ''), (args ?? []).map(String))
  })
  handle('relay.startConnectorJob', async ({ relay: botId, kind, review }) => {
    const { url, token } = await relays.localRelay(botId)
    return startJob(deps.sys.fetch, url, token, kind, String(review))
  })
  handle('relay.connectorJob', async ({ relay: botId, id }) => {
    const { url, token } = await relays.localRelay(botId)
    return connectorJob(deps.sys.fetch, url, token, String(id))
  })
  handle('relay.cancelConnectorJob', async ({ relay: botId, id }) => {
    const { url, token } = await relays.localRelay(botId)
    return connectorJob(deps.sys.fetch, url, token, String(id), true)
  })

  handle('relay.saveSettings', (edit: SettingsEdit): Promise<View> => {
    const { botId, ...rest } = edit
    if (rest.clearOrcaHook !== undefined) throw new RelayError('Use Delete webhook to clear a binding.', 'conflict')
    return oneRelayEdit(botId, async () => {
      const { key, several } = await relays.botRelay(botId)
      return relays.edited(key, (url, token) =>
        several ? saveBot(deps.sys.fetch, url, token, botId, rest) : saveSettings(deps.sys.fetch, url, token, rest))
    })
  })

  // The programs and the model belong to the relay, whichever bots it has.
  handle('relay.savePrograms', ({ relay, transcription }) =>
    oneRelayEdit(relay, () => relays.edited(relay, (url, token) => saveSettings(deps.sys.fetch, url, token, { transcription }))))

  handle('relay.transcriptionHost', async ({ relay: botId, directory }) => {
    const { transcription, instance } = await relays.localTranscription(botId)
    const [host, agent] = await Promise.all([
      inspectTranscription(deps.sys, transcription, directory),
      // The agent prompt is optional: its context never blocks the host check.
      instance ? relays.agentContext(botId, instance).catch(() => undefined) : undefined
    ])
    return agent ? { ...host, agent } : host
  })
  handle('relay.transcriptionAcceleration', async ({ relay: botId }) => {
    const { transcription } = await relays.localTranscription(botId)
    return inspectAcceleration(deps.sys, transcription)
  })
  handle('relay.checkTranscriptionPath', async ({ relay: botId, kind, path }) => {
    await relays.localTranscription(botId)
    if (!['ffmpeg', 'whisper', 'model'].includes(kind)) throw new RelayError('Unknown path kind.', 'invalid_params')
    return checkTranscriptionPath(deps.sys, kind, String(path ?? ''))
  })
  // The dialog closes with the request (the panel's timeout, or the panel closing).
  handle('relay.pickTranscriptionPath', async ({ relay: botId, kind }, context) => {
    await relays.localTranscription(botId)
    if (!['ffmpeg', 'whisper', 'model', 'folder'].includes(kind)) throw new RelayError('Unknown path kind.', 'invalid_params')
    return pickOnce(() => deps.sys.pickFile(kind, context.signal))
  })
  handle('relay.downloadModel', ({ relay: botId, model, directory }) => relays.downloadModel(botId, model, directory))
  handle('relay.modelDownload', ({ relay: botId }) => relays.modelDownload(botId))
  handle('relay.cancelModelDownload', ({ relay: botId }) => relays.cancelModel(botId))

  handle('relay.removeConnector', async ({ relay, id, seen }) => {
    await relays.unchanged(await relays.running(relay), id, seen)
    return relays.edited(relay, (url, token) => removeConnector(deps.sys.fetch, url, token, id))
  })

  handle('relay.pairing', async ({ relay: botId, id }) => {
    const reach = await relays.running(botId)
    return pairing(deps.sys.fetch, reach.url, reach.token, id)
  })

  handle('relay.webhooks', async ({ botId }) => {
    const info = await listWebhooks(deps.sys, botId)
    if (info.error) orca.log(`orca webhooks list failed: ${info.error}`)
    return info
  })

  handle('relay.deleteWebhook', ({ botId, hookId }) => oneRelayEdit(botId, async () => {
    const bot = await relays.named(botId)
    const { deleted, notice } = await relays.deleteBoundWebhook(botId, hookId)
    return { ...(await relays.view()), deleted, ...(notice ? { notice } : {}) }
  }))

  handle('relay.removalWebhooks', async ({ relay, botId }) => ({ webhooks: await relays.removalWebhooks(relay, botId) }))

  handle('relay.removeBot', ({ botId, keepWebhook, expectedHookId, alsoDelete }) => oneRelayEdit(botId, () => alone(async () => {
    const { bot } = await relays.botHere(botId)
    if ((await relays.keyOf(botId)) !== SHARED) throw new RelayError('This bot is not in the shared relay.', 'conflict')
    try {
      const notice = await oneAtATime(SHARED, () => relays.removeFromShared(bot.id, keepWebhook === true, { expectedHookId, alsoDelete }))
      orca.log(`took bot ${bot.id} out of the shared relay`)
      return { ...(await relays.view()), ...(notice ? { notice } : {}) }
    } catch (err) {
      orca.log(`could not take bot ${bot.id} out of the shared relay: ${message(err)}`)
      throw err
    } finally {
      relays.notify()
    }
  })))

  handle('relay.removeRelay', ({ relay: botId, keepWebhook, expectedHookId, expectedHookIds, alsoDelete, seen }) => oneRelayEdit(botId, () => alone(async () => {
    const bot = await relays.owner(botId)
    const m = await managedOf(bot.id, 'removed')
    await relays.asShown(bot.id, seen)
    try {
      const notice = await relays.remove(bot.id, { ...m, botName: bot.name }, keepWebhook === true, { expectedHookId, expectedHookIds, alsoDelete })
      orca.log(`removed the relay of bot ${bot.id} (${m.instance})`)
      return { ...(await relays.view()), ...(notice ? { notice } : {}) }
    } catch (err) {
      orca.log(`could not remove the relay of bot ${bot.id}: ${message(err)}`)
      throw err
    } finally {
      relays.notify()
    }
  })))

  handle('relay.checkMove', async ({ config }) => relays.checkMove(config, (await relays.toMove(config)).entry))
  handle('relay.prepareMove', async ({ config }) => {
    await alone(() => relays.prepareMove(config))
    return relays.view()
  })
  handle('relay.cancelMove', async ({ config }) => {
    await alone(() => relays.cancelMove(config))
    return relays.view()
  })
  /** One move at a time, and no other change to its bot or to the shared relay meanwhile. */
  const moving = <T>(botId: string, work: () => Promise<T>) => oneRelayEdit(botId, () => {
    const turn = creation.then(() => alone(() => (botId === SHARED ? work() : oneAtATime(SHARED, work))))
    creation = turn.then(() => undefined, () => undefined)
    return turn
  })
  /** The confirmation named the bot; another one can have this settings file by now. */
  const sameBot = (botId: string, seen: string | undefined) => {
    if (seen !== undefined && seen !== botId) throw new RelayError('This relay belongs to another bot now, so nothing was changed. Look at it again.', 'conflict')
  }
  handle('relay.move', async ({ config, botId }) => {
    const { entry } = await relays.toMove(config)
    sameBot(entry.botId, botId)
    return inTime(SHARED, moving(entry.botId, async () => {
      await relays.move(config)
      return relays.view()
    }))
  })
  handle('relay.undoMove', async ({ config, botId: seen }) => {
    const { botId } = await relays.moveEntry(config)
    sameBot(botId, seen)
    return inTime(SHARED, moving(botId, async () => {
      const notes = await relays.undoMove(config)
      return { ...(await relays.view()), ...(notes.length ? { notice: notes.join(' ') } : {}) }
    }))
  })
  handle('relay.setAsideMoves', ({ files }) => inTime(SHARED, moving(SHARED, async () => {
    const notice = await relays.setAsideMoves(files)
    return { ...(await relays.view()), notice }
  })))
  handle('relay.closeOldAddress', async ({ config }) => {
    await oneAtATime(SHARED, () => relays.closeOldAddress(config))
    return relays.view()
  })

  handle('relay.removeLeft', ({ botId, shared }) => oneRelayEdit(botId, () => alone(async () => {
    const notice = await relays.removeLeft(botId, shared)
    return { ...(await relays.view()), ...(notice ? { notice } : {}) }
  })))

  handle('relay.test', async ({ botId }) => {
    const { reach, several } = await relays.botRelay(botId)
    const { via } = await sendTest(deps.sys.fetch, reach.url, reach.token, several ? botId : undefined)
    return { via }
  })

  handle('relay.invite', async ({ relay: botId, id }) => {
    const reach = await relays.running(botId)
    const invite = await createInvite(deps.sys.fetch, reach.url, reach.token, id)
    relays.notify()
    return invite
  })

  handle('relay.revokeInvite', async ({ relay: botId, id, invite }) => {
    const reach = await relays.running(botId)
    await revokeInvite(deps.sys.fetch, reach.url, reach.token, id, invite)
    return relays.view()
  })

  handle('relay.markRequest', async ({ relay: botId, id, kind, request, action }) => {
    const reach = await relays.running(botId)
    const body = action === 'forget' ? { kind, id: request, forget: true } : { kind, id: request, ignored: action === 'ignore' }
    await markRequest(deps.sys.fetch, reach.url, reach.token, id, body)
    return relays.view()
  })

  handle('relay.checkTelegram', ({ token }) => checkTelegramToken(deps.sys.fetch, String(token ?? '')))

  checkBots = () => relays.checkBots(oneRelayEdit)
  void relays.startAll().then(() => { if (deps.botsEveryMs > 0) void checkBots() })
  // Programs a removal moved aside because an open chat still ran them.
  void clearMovedPrograms(deps.sys)
  if (deps.botsEveryMs > 0) {
    botsTimer = setInterval(() => {
      void checkBots()
      void clearMovedPrograms(deps.sys)
    }, deps.botsEveryMs)
  }
  if (deps.statusEveryMs > 0) {
    // A relay that stops or fails without an event still shows in the status bar.
    statusTimer = setInterval(() => void relays.refreshStatus(), deps.statusEveryMs)
  }
}

let statusTimer: ReturnType<typeof setInterval> | null = null
let botsTimer: ReturnType<typeof setInterval> | null = null

/** Looks once for the bots of the relays (the tests' own clock tick). */
export let checkBots: () => Promise<void> = async () => undefined

/** Orca gives a stopping worker 2 s: relays run inside Orca stop with it. */
export async function deactivate(): Promise<void> {
  if (statusTimer) clearInterval(statusTimer)
  statusTimer = null
  if (botsTimer) clearInterval(botsTimer)
  botsTimer = null
  checkBots = async () => undefined
  await active?.stopAll()
  active = null
}
