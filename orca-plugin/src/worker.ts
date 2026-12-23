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
  createRelay,
  findBinary,
  inspectLocalRelay,
  installBinary,
  installService,
  instances,
  ownPrograms,
  relayUpgradeRelease,
  releaseTarget,
  removePrograms,
  stageRelayUpgrade,
  stageLocalRelay,
  supportsPanelRelease,
  startService,
  stopRunning,
  stopService,
  Supervisor,
  uninstallService,
  verifyLocalBinary,
  programThere,
  verifyManagedRelay,
  type Instance,
  type Managed
} from './local'
import { plain } from './plain'
import type { Bot, BotAvatar, ConnectorEdit, LeftRelay, LinkInfo, LocalRelayBuild, SettingsEdit, Setup, View } from './protocol'
import {
  checkTelegramToken,
  checkToken,
  connectorJob,
  connectors,
  createInvite,
  markRequest,
  olderVersion,
  pairing,
  RelayError,
  relayUrl,
  removeConnector,
  reviewConnector,
  revokeInvite,
  saveConnector,
  saveSettings,
  sendTest,
  startJob,
  waitForRestart
} from './relay'
import { pathsOf, realSys, relayPaths, type Sys } from './system'
import { relayHealth, statusItem, type BotRelay } from './status'
import { listWebhooks } from './webhooks'
import { ensureRelayTool, toolCommand } from './bot-tools'
import { BotWatch } from './deleted-bots'
import { clearMovedPrograms, deleteAutomation, removalProgram, removeManagedRelay, webhookToDelete, type OtherConfig } from './removal'
import { checkTranscriptionPath, downloadWhisperModel, inspectAcceleration, inspectTranscription, type ModelDownload } from './transcription'
import { WHISPER_MODELS } from './transcription-models'

/** Storage: relays on other machines. Legacy links lack a credential ID. */
const REMOTE = 'links'
/** Storage: relays the plugin set up, `{ [botId]: Managed }`. */
const MANAGED = 'managed'
type RemoteLink = { url: string; id?: string }
const tokenKey = (botId: string, link: RemoteLink) => link.id ? `admin-link:${link.id}` : `admin-token:${botId}`
/** Storage: removing the downloaded programs was started and has not finished. */
const REMOVING_PROGRAM = 'removingProgram'
const STATUS_ITEM = 'relay'

type Focus = { kind: 'bot'; bot: Bot; home: string } | { kind: 'none' } | { kind: 'unknown'; reason: string }
type Reach = { url: string; token: string; kind: 'local' | 'remote'; instance?: Instance; linkId?: string }

/** The relay says it is not an official release program (older relays say nothing). */
const isLocalBuild = (running: { version: string; build?: { official?: boolean } }) => running.build?.official === false

/** Test seams. */
export const deps: {
  sys: Sys
  version: string | null
  restartWait?: Parameters<typeof waitForRestart>[3]
  localWaitMs: number
  /** How often the status bar is refreshed; 0: only after events (tests). */
  statusEveryMs: number
  /** How often the bots of the relays are looked for in Orca. */
  botsEveryMs: number
  now(): number
} = { sys: realSys(), version: null, localWaitMs: 20000, statusEveryMs: 15000, botsEveryMs: 300000, now: () => Date.now() }

async function record<T>(orca: OrcaWorkerApi, key: string): Promise<Record<string, T>> {
  const value = await orca.storage.get(key)
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, T>) : {}
}

const recordWrites = new WeakMap<OrcaWorkerApi, Promise<void>>()

async function setRecord<T>(orca: OrcaWorkerApi, key: string, botId: string, value: T | null): Promise<void> {
  const write = (recordWrites.get(orca) ?? Promise.resolve()).then(async () => {
    const { [botId]: _old, ...rest } = await record<T>(orca, key)
    await orca.storage.set(key, (value === null ? rest : { ...rest, [botId]: value }) as never)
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
  let parsed: unknown
  try {
    parsed = JSON.parse(await deps.sys.readText(pathsOf(deps.sys).join(row.path, 'bot.json')))
  } catch {
    // No bot.json (a project folder) or not JSON: not a bot.
    return { kind: 'none' }
  }
  const { id, name, avatar } = (parsed ?? {}) as { id?: unknown; name?: unknown; avatar?: unknown }
  if (typeof id === 'string' && id.trim() && typeof name === 'string' && name.trim()) {
    const picture = await botAvatar(avatar).catch(() => null)
    return { kind: 'bot', home: row.path, bot: { id: id.trim(), name: name.trim(), ...(picture ? { avatar: picture } : {}) } }
  }
  return { kind: 'none' }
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

  managed(): Promise<Record<string, Managed>> {
    return record<Managed>(this.orca, MANAGED)
  }

  /** How to reach a bot's relay: the one on this machine that serves it, else a remote link. */
  async reach(bot: Bot, live?: Instance[]): Promise<Reach | null> {
    const all = live ?? (await instances(deps.sys))
    const local = all.find((i) => i.orcaBotId === bot.id)
    if (local) return { url: local.url, token: local.token, kind: 'local', instance: local }
    const remote = (await record<RemoteLink>(this.orca, REMOTE))[bot.id]
    const token = remote ? await this.orca.secrets.get(tokenKey(bot.id, remote)) : null
    if (remote && token) return { url: remote.url, token, kind: 'remote', linkId: remote.id }
    return null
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
      candidates: live.filter((i) => !i.orcaBotId).map((i) => ({ url: i.url, botName: i.botName, version: i.version }))
    }
  }

  async viewFor(bot: Bot): Promise<View> {
    return this.withLeft(await this.botView(bot))
  }

  private async withLeft(view: View): Promise<View> {
    const left = await this.left()
    return left.length ? { ...view, left } : view
  }

  private async botView(bot: Bot): Promise<View> {
    const live = await instances(deps.sys)
    const reach = await this.reach(bot, live)
    const mine = (await this.managed())[bot.id]
    const ours = !!mine && reach?.kind === 'local' && samePath(reach.instance?.configFile, mine.configFile)
    const setup = await this.setup(live, !reach || ours ? mine : undefined)
    if (!reach) {
      if (!mine) return { focus: 'bot', bot, link: null, setup }
      // Set up by the plugin, not running now.
      const link: LinkInfo = {
        url: `http://127.0.0.1:${mine.port}`, kind: 'local', mode: mine.mode, running: false, stopped: !!mine.stopped,
        ...(!setup.binary ? { programMissing: true } : setup.updateAvailable || !setup.binaryVersion ? { upgradeNeeded: true } : {}),
        ...(mine.serviceLeft ? { serviceLeft: true } : {})
      }
      return { focus: 'bot', bot, link, relay: null, error: null, setup }
    }
    const link: LinkInfo = {
      url: reach.url, kind: reach.kind, mode: ours ? mine.mode : null, running: true,
      canUpgrade: ours && mine.mode === 'orca' && !!releaseTarget(deps.sys.platform, deps.sys.arch) &&
        !!this.supervisor.binaryFor(bot.id, reach.instance?.pid ?? 0),
      ...(ours && !setup.binary ? { programMissing: true } : {}),
      ...(ours && mine.serviceLeft ? { serviceLeft: true } : {}),
      ...(ours && mine.mode === 'service' && mine.needsServiceInstall ? { serviceMissing: true } : {})
    }
    this.follow(bot.id, reach)
    if (ours) void this.ensureTool(bot.id, reach.instance).catch((err) => this.orca.log(`could not give bot ${bot.id} its relay tools: ${message(err)}`))
    try {
      const relay = await connectors(deps.sys.fetch, reach.url, reach.token)
      link.upgradeNeeded = !relay.transcription || olderVersion(relay.version, setup.version)
      return { focus: 'bot', bot, link, relay, error: null, setup }
    } catch (err) {
      const upgradeNeeded = err instanceof RelayError && err.httpStatus === 404
      return { focus: 'bot', bot, link: { ...link, running: upgradeNeeded, upgradeNeeded }, relay: null, error: message(err), setup }
    }
  }

  async view(): Promise<View> {
    const focus = await focusedBot(this.orca)
    if (focus.kind === 'none') return this.withLeft({ focus: 'none' })
    if (focus.kind === 'unknown') return this.withLeft({ focus: 'unknown', reason: focus.reason })
    return this.viewFor(focus.bot)
  }

  /** The bot a request is about must be the one selected: the panel cannot act on another. */
  async selected(botId: string): Promise<Bot> {
    return (await this.selectedFocus(botId)).bot
  }

  async selectedFocus(botId: string): Promise<{ bot: Bot; home: string }> {
    const focus = await focusedBot(this.orca)
    if (focus.kind !== 'bot' || focus.bot.id !== botId) {
      throw new RelayError('Another bot is selected now. Try again.', 'conflict')
    }
    return focus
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
      const now = (await instances(deps.sys)).find((i) => i.url === reach.url && i.orcaBotId === botId)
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
    if (orphan && (orphan.orcaBotId !== botId || !(await stopRunning(deps.sys, orphan, m.port)))) {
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
      .map(([id, other]) => ({ file: other.configFile, botId: id, bot: other.botName }))
  }

  /** The webhook a running relay delivers to, or null: one too old to name it, whose settings do. */
  private webhookOf(relay: Instance) {
    return connectors(deps.sys.fetch, relay.url, relay.token).then(
      ({ webhook }) => webhook.configured && webhook.orcaHookId === undefined ? null : webhook, () => null)
  }

  /** What to do when the orca-relay program is missing. */
  private async installHint(): Promise<string> {
    return supportsPanelRelease(await pluginVersion()) && releaseTarget(deps.sys.platform, deps.sys.arch)
      ? 'Press Install orca-relay in the Service tab.'
      : `Download it from the project’s releases on GitHub and put it in ${(await ownPrograms(deps.sys)).folder}.`
  }

  /** Whether the program this bot's relay runs, or would run, is not on this computer. */
  async programMissing(m: Managed | undefined): Promise<boolean> {
    return m?.binary ? !(await programThere(deps.sys, m.binary)) : (await findBinary(deps.sys)) === null
  }

  /** Relays the plugin runs inside Orca start with the worker. */
  async startAll(): Promise<void> {
    for (const [botId, m] of Object.entries(await this.managed())) {
      if (m.mode !== 'orca' || m.stopped) continue
      try {
        await this.start(botId, m)
        await this.ensureTool(botId).catch((err) => this.orca.log(`could not give bot ${botId} its relay tools: ${message(err)}`))
      } catch (err) {
        this.orca.log(`could not start the relay of bot ${botId}: ${message(err)}`)
      }
    }
    await this.refreshStatus()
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

  /** Bots whose relay is being removed: they get no relay tool meanwhile. */
  private removing = new Set<string>()

  async remove(botId: string, m: Managed, keepWebhook: boolean, expectedHookId?: string | null, botGone = false): Promise<string | null> {
    const { configDir, dataDir } = this.removalPaths(m)
    const shared = Object.entries(await this.managed()).some(([id, other]) => id !== botId && samePath(other.configFile, m.configFile))
    if (shared) throw new RelayError('Another bot uses this relay’s folder: nothing was removed.', 'conflict')
    this.removing.add(botId)
    try {
      while (this.toolsChecking.has(botId)) await deps.sys.sleep(50)
      this.cancelModel(botId)
      this.toolsChecked.delete(botId)
      const notice = await removeManagedRelay({
        sys: deps.sys, botId, managed: m, configDir, dataDir, keepWebhook, expectedHookId, botGone,
        program: () => removalProgram(deps.sys, () => this.binary(m), async (bin) => !!(await binaryVersion(deps.sys, bin))),
        webhookOf: (relay) => this.webhookOf(relay),
        otherConfigs: await this.otherConfigs(botId),
        installHint: await this.installHint(),
        // A normal stop sends the open batch to the webhook, which another copy of the bot may serve.
        stopChild: () => botGone ? this.supervisor.end(botId) : this.supervisor.stop(botId, 5000),
        save: (next) => setRecord(this.orca, MANAGED, botId, next)
      })
      await setRecord(this.orca, MANAGED, botId, null)
      this.stopFollowing(botId)
      return notice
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
    const ids = Object.keys(await this.managed())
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
    const m = (await this.managed())[botId]
    if (!m?.cleanupError) return
    const { cleanupError: _over, ...rest } = m
    await setRecord(this.orca, MANAGED, botId, rest)
    this.notify()
  }

  /** Removes the relay of a deleted bot, once: after a failure the owner decides. */
  private async cleanUp(botId: string): Promise<void> {
    const m = (await this.managed())[botId]
    if (!m || m.cleanupError || this.closing) return
    const sends = await this.sendsWhenStopped(botId, m)
    if (sends === undefined || sends === 0) {
      // Removing another one may have taken a while: the bot can be back since the last look.
      if ((await this.bots.now(botId)) === 'gone' && !this.closing) await this.removeWithoutBot(botId, m)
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
      const now = (await this.managed())[botId]
      if (now) await setRecord(this.orca, MANAGED, botId, { ...now, cleanupError: message(err) })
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
  private async left(): Promise<LeftRelay[]> {
    const left: LeftRelay[] = []
    for (const [botId, m] of Object.entries(await this.managed())) {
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
  async removeLeft(botId: string): Promise<string | null> {
    const m = (await this.managed())[botId]
    if (!m) throw new RelayError('This relay is already removed.', 'conflict')
    if (!this.leftWhy(botId, m)) throw new RelayError('Orca has the bot of this relay: select it and remove the relay on the Service tab.', 'conflict')
    const where = await this.bots.now(botId)
    if (where === 'here') {
      this.waiting.delete(botId)
      await this.found(botId)
      this.notify()
      throw new RelayError('Orca lists the bot of this relay again. Nothing was removed.', 'conflict')
    }
    if (where === 'unknown') throw new RelayError('Orca did not list its bots, so nothing was removed. Try again in a moment.')
    return this.removeWithoutBot(botId, m)
  }

  async stopAll(): Promise<void> {
    this.closing = true
    for (const job of this.modelJobs.values()) job.abort.abort()
    for (const botId of this.following.keys()) this.stopFollowing(botId)
    await this.supervisor.stopAll()
  }

  /** The status bar: how many bots' relays run, and whether a channel has a problem. */
  async refreshStatus(): Promise<void> {
    const live = (await instances(deps.sys)).filter((i) => i.orcaBotId)
    const relays: BotRelay[] = []
    for (const inst of live) {
      try {
        const info = await connectors(deps.sys.fetch, inst.url, inst.token)
        relays.push(relayHealth(info))
      } catch {
        relays.push({ bot: inst.botName, state: 'not answering' })
      }
    }
    for (const [botId, m] of Object.entries(await this.managed())) {
      if (live.some((i) => samePath(i.configFile, m.configFile))) continue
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
      const live = (await instances(deps.sys)).some((i) => i.orcaBotId === botId &&
        i.url === `http://127.0.0.1:${m.port}` && samePath(i.configFile, m.configFile))
      if (live) return
      await deps.sys.sleep(500)
    }
    throw new RelayError('The managed relay did not answer on its configured port.', 'conflict')
  }

  /** The panel updates only the exact process it currently runs, with a known rollback binary. */
  async upgradeTarget(botId: string) {
    const bot = await this.selected(botId)
    const managed = (await this.managed())[bot.id]
    const reach = await this.reach(bot)
    const instance = reach?.instance
    const binary = this.supervisor.binaryFor(bot.id, instance?.pid ?? 0)
    if (!managed || managed.mode !== 'orca' || !instance || !binary ||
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
      stopping = true
      await this.supervisor.stop(botId, 5000)
      if (!(await deps.sys.portFree(next.port))) throw new RelayError('The relay did not release its port.')
      await this.start(botId, next)
      if (!(await this.verifyUpgrade(botId, initial.instance.token, next, version))) {
        throw new RelayError('The updated relay did not reconnect with the expected capabilities.')
      }
      await setRecord(this.orca, MANAGED, botId, next)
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
    return this.viewFor(initial.bot)
  }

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

  /** Runs an edit on the selected bot's relay, then waits for the relay when it restarts (`run`
   *  answers false when it does not). */
  async edited(botId: string, run: (url: string, token: string) => Promise<boolean | void>): Promise<View> {
    const bot = await this.selected(botId)
    const reach = await this.reach(bot)
    if (!reach) throw new RelayError('This bot has no running relay.', 'conflict')
    if ((await run(reach.url, reach.token)) !== false) await this.restarted(reach)
    this.notify()
    return this.viewFor(bot)
  }

  /** The bot's relay on this computer: only there are connectors of the owner's own added. */
  async localRelay(botId: string): Promise<Reach> {
    const reach = await this.reach(await this.selected(botId))
    if (reach?.kind !== 'local') {
      throw new RelayError("A connector of your own is added and set up on the relay's computer.", 'conflict')
    }
    return reach
  }

  async localTranscription(botId: string) {
    const bot = await this.selected(botId)
    const reach = await this.reach(bot)
    if (reach?.kind !== 'local' || reach.instance?.orcaBotId !== botId) {
      throw new RelayError('Manage model files on the machine running this bot’s relay.', 'conflict')
    }
    const { transcription, editable } = await connectors(deps.sys.fetch, reach.url, reach.token)
    if (!transcription) throw new RelayError('Update this relay to manage transcription.', 'conflict')
    return { transcription, editable, bot, instance: reach.instance }
  }

  /** Bots whose relay tool was checked in this worker's life, with the programs it was checked for. */
  private toolsChecked = new Map<string, string>()

  /**
   * Registers the bot's relay tools (orca-relay mcp) as one of the bot's own MCP servers. The
   * shared or managed program serves it when it advertises exact bot ID matching.
   */
  async ensureTool(botId: string, instance?: Instance): Promise<void> {
    const managed = (await this.managed())[botId]
    const running = instance ? this.supervisor.binaryFor(botId, instance.pid ?? 0) : null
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

  /** Fetch the current binding using the relay's local, bot-specific discovery record. */
  async webhookBinding(botId: string) {
    const bot = await this.selected(botId)
    const reach = await this.reach(bot)
    if (reach?.kind !== 'local' || reach.instance?.orcaBotId !== botId) {
      throw new RelayError('Start this bot’s local relay to verify its webhook.', 'conflict')
    }
    const info = await connectors(deps.sys.fetch, reach.url, reach.token)
    return { reach, info }
  }

  /** Deletes the webhook automation by the rules of a removal, then clears the relay's saved URL. */
  async deleteBoundWebhook(botId: string, hookId: string): Promise<{ deleted: boolean; notice: string | null }> {
    const { reach, info } = await this.webhookBinding(botId)
    if (!info.webhook.configured || info.webhook.orcaHookId !== hookId) {
      throw new RelayError('The relay’s webhook changed. Refresh and try again.', 'conflict')
    }
    if (!info.editable || info.settings.envManaged.some((key) => key.startsWith('RELAY_WEBHOOK'))) {
      throw new RelayError('The relay’s webhook settings cannot be cleared from this panel.', 'conflict')
    }
    const step = <T>(work: Promise<T>) => work.catch((err) => {
      throw new RelayError(`Could not delete the webhook automation in Orca: ${message(err).replace(/[.!]?$/, '.')} The saved URL was kept. Try again.`, 'conflict')
    })
    const { automation, notice } = await step(webhookToDelete({
      sys: deps.sys, botId, ownConfig: reach.instance?.configFile ?? null,
      others: (await instances(deps.sys)).filter((i) => i.url !== reach.url),
      otherConfigs: await this.otherConfigs(botId), webhookOf: (relay) => this.webhookOf(relay)
    }, hookId))
    if (automation) await step(deleteAutomation(deps.sys, botId, hookId, automation))
    try {
      await saveSettings(deps.sys.fetch, reach.url, reach.token, { clearOrcaHook: hookId })
      await this.restarted(reach)
      this.notify()
    } catch {
      throw new RelayError(`${automation ? 'Orca deleted the automation, but the' : 'The'} relay’s saved URL could not be cleared. Clear it again in Settings.`, 'conflict')
    }
    return { deleted: !!automation, notice }
  }
}

let active: Relays | null = null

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
  const changingRelay = new Set<string>()
  let creation = Promise.resolve()
  const oneRelayEdit = async <T>(botId: string, edit: () => Promise<T>): Promise<T> => {
    if (changingRelay.has(botId)) throw new RelayError('Another change to this relay is in progress.', 'conflict')
    changingRelay.add(botId)
    try {
      return await edit()
    } finally {
      changingRelay.delete(botId)
    }
  }
  const managedOf = async (botId: string, what: string) => {
    const m = (await relays.managed())[botId]
    if (!m) throw new RelayError(`Only a relay this panel set up can be ${what} here.`, 'conflict')
    if (what === 'removed') return m
    // Using the relay again ends a removal that stopped halfway: what it settled no longer holds.
    const { removal: _halfway, ...rest } = m
    return rest
  }

  handle('relay.view', () => relays.view())

  // In line with new relays and with removing the program.
  handle('relay.install', ({ botId }) => oneRelayEdit(botId, () => {
    const install = creation.then(async () => {
      const bot = await relays.selected(botId)
      const live = await instances(deps.sys)
      const managed = await relays.managed()
      const m = managed[botId]
      const missing = await relays.programMissing(m)
      // With its program there, a relay is updated, not installed over. A missing one takes the
      // place of nothing: a release goes into a folder of its own, next to those of other relays.
      if (!missing && (live.length || await relays.reach(bot, live) || Object.keys(managed).length)) {
        throw new RelayError('Use Update relay on the linked bot, or update the shared program from its installer.', 'conflict')
      }
      // A logon service holds the path of the program it was registered with, so the next Start
      // registers it again: this bot's, and those of others that ran the missing shared program.
      if (missing) {
        for (const [id, other] of Object.entries(managed)) {
          if (other.mode === 'service' && (id === botId || !other.binary)) await setRecord(orca, MANAGED, id, { ...other, needsServiceInstall: true })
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
        const { binary: _binary, binaryVersion: _version, binarySha256: _digest, ...rest } = m
        await setRecord(orca, MANAGED, botId, { ...rest, ...(m.mode === 'service' ? { needsServiceInstall: true } : {}) })
      }
      relays.notify()
      return relays.viewFor(bot)
    })
    creation = install.then(() => undefined, () => undefined)
    return install
  }))

  handle('relay.removeProgram', ({ botId }) => {
    // In line with new relays: one must not be set up while its program goes.
    const removal = creation.then(async () => {
      const bot = await relays.selected(botId)
      if (Object.keys(await relays.managed()).length || (await instances(deps.sys)).length) {
        throw new RelayError('Remove or stop the relays on this computer first: they run this program.', 'conflict')
      }
      // Until it is done the panel keeps offering it, also with half of the programs gone.
      await orca.storage.set(REMOVING_PROGRAM, true)
      await removePrograms(deps.sys).finally(() => relays.notify())
      await orca.storage.set(REMOVING_PROGRAM, false)
      relays.notify()
      return relays.viewFor(bot)
    })
    creation = removal.then(() => undefined, () => undefined)
    return removal
  })

  handle('relay.checkUpgrade', async ({ botId }) => {
    const { running } = await relays.upgradeTarget(botId)
    const release = await relayUpgradeRelease(deps.sys, running.version, await pluginVersion(), isLocalBuild(running))
    return release ? { version: release.version, running: running.version } : null
  })
  handle('relay.upgrade', ({ botId, version, running }) =>
    oneRelayEdit(botId, () => relays.upgrade(botId, version, running)))

  handle('relay.reviewLocalBuild', async ({ botId, path }, context) => {
    const panel = relayPanel(context)
    const initial = await relays.upgradeTarget(botId)
    const file = await inspectLocalRelay(deps.sys, path)
    context.signal.throwIfAborted()
    const offer = { ...file, reviewId: randomUUID() }
    localReviews.set(botId, { offer, initial, panel, expires: Date.now() + 5 * 60_000 })
    return offer
  })

  handle('relay.pickLocalBuild', async ({ botId }, context) => {
    relayPanel(context)
    await relays.upgradeTarget(botId)
    return pickOnce(() => deps.sys.pickFile('relay', context.signal))
  })

  handle('relay.useLocalBuild', ({ botId, reviewId, trusted }, context) => oneRelayEdit(botId, async () => {
    const panel = relayPanel(context)
    const reviewed = localReviews.get(botId)
    if (trusted !== true || !reviewed || reviewed.panel !== panel || reviewed.offer.reviewId !== reviewId ||
        reviewed.expires <= Date.now()) {
      throw new RelayError('Review the local executable and confirm that you trust it.', 'conflict')
    }
    localReviews.delete(botId)
    return relays.useLocalBuild(reviewed.initial, reviewed.offer, context.signal)
  }))

  handle('relay.create', ({ botId, mode }) => oneRelayEdit(botId, () => {
    const create = creation.then(async () => {
      const { bot, home } = await relays.selectedFocus(botId)
      if ((await relays.reach(bot)) || (await relays.managed())[bot.id]) {
        throw new RelayError('This bot already has a relay.', 'conflict')
      }
      const bin = await relays.binary()
      const taken = [
        ...(await instances(deps.sys)).map((i) => Number(new URL(i.url).port)),
        ...Object.values(await relays.managed()).map((m) => m.port)
      ]
      const m = await createRelay(deps.sys, bin, bot, home, mode, taken)
      const pending = { ...m, botName: bot.name, stopped: true, needsServiceInstall: mode === 'service' }
      await setRecord(orca, MANAGED, bot.id, pending)
      await relays.start(bot.id, pending)
      await relays.waitForManaged(bot.id, pending)
      await setRecord(orca, MANAGED, bot.id, { ...pending, needsServiceInstall: false, stopped: false })
      relays.notify()
      return relays.viewFor(bot)
    })
    creation = create.then(() => undefined, () => undefined)
    return create
  }))

  handle('relay.pair', async ({ botId, url }) => {
    const bot = await relays.selected(botId)
    const inst = (await instances(deps.sys)).find((i) => i.url === url)
    if (!inst) throw new RelayError('That relay is not running any more.', 'conflict')
    if (inst.orcaBotId && inst.orcaBotId !== bot.id) throw new RelayError('That relay serves another bot.', 'conflict')
    await saveSettings(deps.sys.fetch, inst.url, inst.token, { orcaBotId: bot.id, botName: bot.name })
    await relays.waitForLocal(bot.id)
    relays.notify()
    return relays.viewFor(bot)
  })

  handle('relay.linkRemote', ({ botId, url, token }) => oneRelayEdit(botId, async () => {
    const bot = await relays.selected(botId)
    const base = relayUrl(url)
    const secret = checkToken(token)
    // Only a relay that accepts the token is linked.
    await connectors(deps.sys.fetch, base, secret)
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
    return relays.viewFor(bot)
  }))

  handle('relay.unlink', ({ botId }) => oneRelayEdit(botId, async () => {
    const bot = await relays.selected(botId)
    if ((await relays.managed())[bot.id]) {
      throw new RelayError('This panel set this relay up for the bot: stop it instead.', 'conflict')
    }
    const reach = await relays.reach(bot)
    if (reach?.kind === 'local') {
      await saveSettings(deps.sys.fetch, reach.url, reach.token, { orcaBotId: '' })
      await relays.restarted(reach)
    }
    const previous = (await record<RemoteLink>(orca, REMOTE))[botId]
    await setRecord(orca, REMOTE, botId, null)
    relays.stopFollowing(botId)
    if (previous) await orca.secrets.delete(tokenKey(botId, previous)).catch(() => undefined)
    relays.notify()
    return relays.viewFor(bot)
  }))

  handle('relay.setMode', ({ botId, mode }) => oneRelayEdit(botId, async () => {
    const bot = await relays.selected(botId)
    const m = await managedOf(bot.id, 'switched')
    const { serviceLeft, ...plain } = m
    // The same mode again only repairs its logon service: one left behind, or one that is missing.
    const live = await relays.runningAs(m)
    if (m.mode === mode && !(mode === 'orca' ? serviceLeft : m.needsServiceInstall && live)) return relays.viewFor(bot)
    const save = (next: Managed) => setRecord(orca, MANAGED, bot.id, next)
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
      return relays.viewFor(bot)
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
      return relays.viewFor(bot)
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
    return relays.viewFor(bot)
  }))

  handle('relay.start', ({ botId }) => oneRelayEdit(botId, async () => {
    const bot = await relays.selected(botId)
    const m = await managedOf(bot.id, 'started')
    await relays.start(bot.id, m)
    await relays.waitForManaged(bot.id, m)
    await setRecord(orca, MANAGED, bot.id, { ...m, botName: bot.name, stopped: false, needsServiceInstall: false })
    relays.notify()
    return relays.viewFor(bot)
  }))

  handle('relay.stop', ({ botId }) => oneRelayEdit(botId, async () => {
    const bot = await relays.selected(botId)
    const m = await managedOf(bot.id, 'stopped')
    await relays.stop(bot.id, m)
    await setRecord(orca, MANAGED, bot.id, { ...m, botName: bot.name, stopped: true })
    relays.notify()
    return relays.viewFor(bot)
  }))

  handle('relay.saveConnector', async (edit: ConnectorEdit): Promise<View> => {
    const { botId, ...rest } = edit
    if (rest.review !== undefined || rest.channel !== undefined || rest.settings) await relays.localRelay(botId)
    return relays.edited(botId, (url, token) => saveConnector(deps.sys.fetch, url, token, rest))
  })

  // Adding a connector of the owner's own. The relay does the reading and the running, with the
  // session token only this computer has; the worker passes on what the owner chose.
  handle('relay.pickConnectorPath', async ({ botId, kind }, context) => {
    await relays.localRelay(botId)
    if (kind !== 'folder' && kind !== 'program') throw new RelayError('Unknown path kind.', 'invalid_params')
    return pickOnce(() => deps.sys.pickFile(kind === 'folder' ? 'connector' : 'program', context.signal))
  })
  handle('relay.reviewConnector', async ({ botId, path, args }) => {
    const { url, token } = await relays.localRelay(botId)
    return reviewConnector(deps.sys.fetch, url, token, String(path ?? ''), (args ?? []).map(String))
  })
  handle('relay.startConnectorJob', async ({ botId, kind, review }) => {
    const { url, token } = await relays.localRelay(botId)
    return startJob(deps.sys.fetch, url, token, kind, String(review))
  })
  handle('relay.connectorJob', async ({ botId, id }) => {
    const { url, token } = await relays.localRelay(botId)
    return connectorJob(deps.sys.fetch, url, token, String(id))
  })
  handle('relay.cancelConnectorJob', async ({ botId, id }) => {
    const { url, token } = await relays.localRelay(botId)
    return connectorJob(deps.sys.fetch, url, token, String(id), true)
  })

  handle('relay.saveSettings', (edit: SettingsEdit): Promise<View> => {
    const { botId, ...rest } = edit
    if (rest.clearOrcaHook !== undefined) throw new RelayError('Use Delete webhook to clear a binding.', 'conflict')
    return oneRelayEdit(botId, () => relays.edited(botId, (url, token) => saveSettings(deps.sys.fetch, url, token, rest)))
  })

  handle('relay.transcriptionHost', async ({ botId, directory }) => {
    const { transcription, instance } = await relays.localTranscription(botId)
    const [host, agent] = await Promise.all([
      inspectTranscription(deps.sys, transcription, directory),
      // The agent prompt is optional: its context never blocks the host check.
      instance ? relays.agentContext(botId, instance).catch(() => undefined) : undefined
    ])
    return agent ? { ...host, agent } : host
  })
  handle('relay.transcriptionAcceleration', async ({ botId }) => {
    const { transcription } = await relays.localTranscription(botId)
    return inspectAcceleration(deps.sys, transcription)
  })
  handle('relay.checkTranscriptionPath', async ({ botId, kind, path }) => {
    await relays.localTranscription(botId)
    if (!['ffmpeg', 'whisper', 'model'].includes(kind)) throw new RelayError('Unknown path kind.', 'invalid_params')
    return checkTranscriptionPath(deps.sys, kind, String(path ?? ''))
  })
  // The dialog closes with the request (the panel's timeout, or the panel closing).
  handle('relay.pickTranscriptionPath', async ({ botId, kind }, context) => {
    await relays.localTranscription(botId)
    if (!['ffmpeg', 'whisper', 'model', 'folder'].includes(kind)) throw new RelayError('Unknown path kind.', 'invalid_params')
    return pickOnce(() => deps.sys.pickFile(kind, context.signal))
  })
  handle('relay.downloadModel', ({ botId, model, directory }) => relays.downloadModel(botId, model, directory))
  handle('relay.modelDownload', async ({ botId }) => {
    await relays.selected(botId)
    return relays.modelDownload(botId)
  })
  handle('relay.cancelModelDownload', async ({ botId }) => {
    await relays.selected(botId)
    return relays.cancelModel(botId)
  })

  handle('relay.removeConnector', ({ botId, id }) =>
    relays.edited(botId, (url, token) => removeConnector(deps.sys.fetch, url, token, id))
  )

  handle('relay.pairing', async ({ botId, id }) => {
    const bot = await relays.selected(botId)
    const reach = await relays.reach(bot)
    if (!reach) throw new RelayError('This bot has no running relay.', 'conflict')
    return pairing(deps.sys.fetch, reach.url, reach.token, id)
  })

  handle('relay.webhooks', async ({ botId }) => {
    const info = await listWebhooks(deps.sys, (await relays.selected(botId)).id)
    if (info.error) orca.log(`orca webhooks list failed: ${info.error}`)
    return info
  })

  handle('relay.deleteWebhook', ({ botId, hookId }) => oneRelayEdit(botId, async () => {
    const bot = await relays.selected(botId)
    const { deleted, notice } = await relays.deleteBoundWebhook(botId, hookId)
    return { ...(await relays.viewFor(bot)), deleted, ...(notice ? { notice } : {}) }
  }))

  handle('relay.removeRelay', ({ botId, keepWebhook, expectedHookId }) => oneRelayEdit(botId, async () => {
    const bot = await relays.selected(botId)
    const m = await managedOf(bot.id, 'removed')
    try {
      const notice = await relays.remove(bot.id, { ...m, botName: bot.name }, keepWebhook === true, expectedHookId)
      orca.log(`removed the relay of bot ${bot.id} (${m.instance})`)
      return { ...(await relays.viewFor(bot)), ...(notice ? { notice } : {}) }
    } catch (err) {
      orca.log(`could not remove the relay of bot ${bot.id}: ${message(err)}`)
      throw err
    } finally {
      relays.notify()
    }
  }))

  handle('relay.removeLeft', ({ botId }) => oneRelayEdit(botId, async () => {
    const notice = await relays.removeLeft(botId)
    return { ...(await relays.view()), ...(notice ? { notice } : {}) }
  }))

  handle('relay.test', async ({ botId }) => {
    const bot = await relays.selected(botId)
    const reach = await relays.reach(bot)
    if (!reach) throw new RelayError('This bot has no running relay.', 'conflict')
    const { via } = await sendTest(deps.sys.fetch, reach.url, reach.token)
    return { via }
  })

  handle('relay.invite', async ({ botId, id }) => {
    const bot = await relays.selected(botId)
    const reach = await relays.reach(bot)
    if (!reach) throw new RelayError('This bot has no running relay.', 'conflict')
    const invite = await createInvite(deps.sys.fetch, reach.url, reach.token, id)
    relays.notify()
    return invite
  })

  handle('relay.revokeInvite', async ({ botId, id, invite }) => {
    const bot = await relays.selected(botId)
    const reach = await relays.reach(bot)
    if (!reach) throw new RelayError('This bot has no running relay.', 'conflict')
    await revokeInvite(deps.sys.fetch, reach.url, reach.token, id, invite)
    return relays.viewFor(bot)
  })

  handle('relay.markRequest', async ({ botId, id, kind, request, action }) => {
    const bot = await relays.selected(botId)
    const reach = await relays.reach(bot)
    if (!reach) throw new RelayError('This bot has no running relay.', 'conflict')
    const body = action === 'forget' ? { kind, id: request, forget: true } : { kind, id: request, ignored: action === 'ignore' }
    await markRequest(deps.sys.fetch, reach.url, reach.token, id, body)
    return relays.viewFor(bot)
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
