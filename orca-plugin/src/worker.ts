// The plugin's worker. It finds the Orca bot selected in the left sidebar and that bot's relay:
// a relay on this machine says which bot it serves in its discovery file (no URL or token is
// typed), one on another machine is linked by URL and admin token (kept in Orca's secrets). It
// sets relays up and runs them as a logon service or inside Orca, follows their events to keep
// the panels and the status bar current, and never hands a token to the panel.
import { join } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { follow } from './events'
import {
  binaryVersion,
  createRelay,
  findBinary,
  installBinary,
  installService,
  instances,
  releaseTarget,
  startService,
  stopRunning,
  stopService,
  Supervisor,
  uninstallService,
  type Instance,
  type Managed
} from './local'
import type { Bot, ConnectorEdit, LinkInfo, SettingsEdit, Setup, View } from './protocol'
import {
  checkTelegramToken,
  checkToken,
  connectors,
  createInvite,
  markRequest,
  revokeInvite,
  olderVersion,
  pairing,
  RelayError,
  relayUrl,
  removeConnector,
  saveConnector,
  saveSettings,
  sendTest,
  waitForRestart
} from './relay'
import { pathsOf, realSys, relayPaths, type Sys } from './system'
import { relayHealth, statusItem, type BotRelay } from './status'
import { deleteWebhook, listWebhooks } from './webhooks'
import { downloadWhisperModel, inspectAcceleration, inspectTranscription, type ModelDownload } from './transcription'
import { WHISPER_MODELS } from './transcription-models'

/** Storage: relays on other machines, `{ [botId]: { url } }` (their tokens are secrets). */
const REMOTE = 'links'
/** Storage: relays the plugin set up, `{ [botId]: Managed }`. */
const MANAGED = 'managed'
const tokenKey = (botId: string) => `admin-token:${botId}`
const STATUS_ITEM = 'relay'

type Focus = { kind: 'bot'; bot: Bot } | { kind: 'none' } | { kind: 'unknown'; reason: string }
type Reach = { url: string; token: string; kind: 'local' | 'remote'; instance?: Instance }

/** Test seams. */
export const deps: {
  sys: Sys
  version: string | null
  restartWait?: Parameters<typeof waitForRestart>[3]
  localWaitMs: number
  /** How often the status bar is refreshed; 0: only after events (tests). */
  statusEveryMs: number
} = { sys: realSys(), version: null, localWaitMs: 20000, statusEveryMs: 15000 }

async function record<T>(orca: OrcaWorkerApi, key: string): Promise<Record<string, T>> {
  const value = await orca.storage.get(key)
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, T>) : {}
}

async function setRecord<T>(orca: OrcaWorkerApi, key: string, botId: string, value: T | null): Promise<void> {
  const { [botId]: _old, ...rest } = await record<T>(orca, key)
  await orca.storage.set(key, (value === null ? rest : { ...rest, [botId]: value }) as never)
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

const plainPath = (p: string) => p.replace(/^\\\\\?\\/, '').replace(/\\/g, '/').toLowerCase()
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
  let rows: { id: string; kind: string; path: string }[]
  try {
    rows = (await orca.host.call('workspace.list')).workspaces
  } catch {
    return { kind: 'unknown', reason: 'Orca did not list its workspaces.' }
  }
  const row = rows.find((r) => r.id === workspaceId)
  if (!row) return { kind: 'unknown', reason: "The focused workspace is not in Orca's list." }
  if (row.kind !== 'folder') return { kind: 'none' }
  let parsed: unknown
  try {
    parsed = JSON.parse(await deps.sys.readText(pathsOf(deps.sys).join(row.path, 'bot.json')))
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

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

class Relays {
  private modelJobs = new Map<string, { progress: ModelDownload; abort: AbortController }>()
  private supervisor: Supervisor
  private following = new Map<string, AbortController>()
  private changed: ReturnType<typeof setTimeout> | null = null

  constructor(private orca: OrcaWorkerApi) {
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
    const remote = (await record<{ url: string }>(this.orca, REMOTE))[bot.id]
    const token = remote ? await this.orca.secrets.get(tokenKey(bot.id)) : null
    if (remote && token) return { url: remote.url, token, kind: 'remote' }
    return null
  }

  async setup(live: Instance[]): Promise<Setup> {
    const binary = await findBinary(deps.sys)
    const found = binary ? await binaryVersion(deps.sys, binary) : null
    const version = await pluginVersion()
    return {
      binary,
      binaryVersion: found,
      version,
      updateAvailable: !!found && olderVersion(found, version),
      canInstall: releaseTarget(deps.sys.platform, deps.sys.arch) !== null,
      candidates: live.filter((i) => !i.orcaBotId).map((i) => ({ url: i.url, botName: i.botName, version: i.version }))
    }
  }

  async viewFor(bot: Bot): Promise<View> {
    const live = await instances(deps.sys)
    const setup = await this.setup(live)
    const reach = await this.reach(bot, live)
    const mine = (await this.managed())[bot.id]
    if (!reach) {
      if (!mine) return { focus: 'bot', bot, link: null, setup }
      // Set up by the plugin, not running now.
      const link: LinkInfo = { url: `http://127.0.0.1:${mine.port}`, kind: 'local', mode: mine.mode, running: false, stopped: !!mine.stopped }
      return { focus: 'bot', bot, link, relay: null, error: null, setup }
    }
    const ours = !!mine && reach.kind === 'local' && samePath(reach.instance?.configFile, mine.configFile)
    const link: LinkInfo = { url: reach.url, kind: reach.kind, mode: ours ? mine.mode : null, running: true }
    this.follow(reach)
    try {
      return { focus: 'bot', bot, link, relay: await connectors(deps.sys.fetch, reach.url, reach.token), error: null, setup }
    } catch (err) {
      return { focus: 'bot', bot, link: { ...link, running: false }, relay: null, error: message(err), setup }
    }
  }

  async view(): Promise<View> {
    const focus = await focusedBot(this.orca)
    if (focus.kind === 'none') return { focus: 'none' }
    if (focus.kind === 'unknown') return { focus: 'unknown', reason: focus.reason }
    return this.viewFor(focus.bot)
  }

  /** The bot a request is about must be the one selected: the panel cannot act on another. */
  async selected(botId: string): Promise<Bot> {
    const focus = await focusedBot(this.orca)
    if (focus.kind !== 'bot' || focus.bot.id !== botId) {
      throw new RelayError('Another bot is selected now. Try again.', 'conflict')
    }
    return focus.bot
  }

  async binary(): Promise<string> {
    const bin = await findBinary(deps.sys)
    if (!bin) throw new RelayError('orca-relay is not installed: install it first.', 'conflict')
    if (!(await binaryVersion(deps.sys, bin))) {
      throw new RelayError(`${bin} is too old for this panel: update it first.`, 'conflict')
    }
    return bin
  }

  /** Follows a relay's events (once per relay) while the worker runs. */
  follow(reach: Reach): void {
    if (this.following.has(reach.url)) return
    const stop = new AbortController()
    this.following.set(reach.url, stop)
    const target = async () => {
      if (reach.kind === 'remote') return reach
      // A local relay gets a new session token at each start: read its discovery file again.
      const now = (await instances(deps.sys)).find((i) => i.url === reach.url)
      return now ? { url: now.url, token: now.token } : null
    }
    void follow(deps.sys.fetch, target, () => this.notify(), stop.signal, deps.sys.sleep).finally(() =>
      this.following.delete(reach.url)
    )
  }

  /** Starts a relay the plugin set up, in its mode; one an earlier worker left running is stopped first. */
  async start(botId: string, m: Managed): Promise<void> {
    const bin = await this.binary()
    if (m.mode === 'service') {
      await startService(deps.sys, bin, m)
      return
    }
    if (this.supervisor.running(botId)) return
    const orphan = (await instances(deps.sys)).find((i) => samePath(i.configFile, m.configFile))
    if (orphan && !(await stopRunning(deps.sys, orphan, m.port))) {
      throw new RelayError(`Port ${m.port} is still taken by an earlier relay. Try again in a moment.`, 'conflict')
    }
    if (!orphan && !(await deps.sys.portFree(m.port))) {
      throw new RelayError(`Another program uses port ${m.port}.`, 'conflict')
    }
    this.supervisor.start(botId, bin, m)
  }

  async stop(botId: string, m: Managed): Promise<void> {
    if (m.mode === 'service') {
      await stopService(deps.sys, await this.binary(), m)
      return
    }
    await this.supervisor.stop(botId)
  }

  /** Relays the plugin runs inside Orca start with the worker. */
  async startAll(): Promise<void> {
    for (const [botId, m] of Object.entries(await this.managed())) {
      if (m.mode !== 'orca' || m.stopped) continue
      try {
        await this.start(botId, m)
      } catch (err) {
        this.orca.log(`could not start the relay of bot ${botId}: ${message(err)}`)
      }
    }
    await this.refreshStatus()
  }

  /**
   * Removes a relay the panel set up for a bot: stops it, removes its logon service, and deletes
   * its own config and data folders (WhatsApp session, tokens, buffered messages). Only those two
   * folders, and only when they are where the panel puts a bot's relay.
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

  async remove(botId: string, m: Managed): Promise<void> {
    const { configDir, dataDir } = this.removalPaths(m)
    const bin = await findBinary(deps.sys)
    const live = (await instances(deps.sys)).find((i) => samePath(i.configFile, m.configFile))
    if (live && live.orcaBotId !== botId) throw new RelayError('This relay is now linked to another bot.', 'conflict')
    if (m.mode === 'service' && bin) {
      await stopService(deps.sys, bin, m).catch(() => undefined)
      await uninstallService(deps.sys, bin, m)
    } else {
      await this.supervisor.stop(botId)
    }
    if (live && !(await stopRunning(deps.sys, live, m.port))) {
      throw new RelayError('The relay did not stop: nothing was deleted. Try again in a moment.', 'conflict')
    }
    await deps.sys.remove(configDir)
    await deps.sys.remove(dataDir)
  }

  async stopAll(): Promise<void> {
    for (const job of this.modelJobs.values()) job.abort.abort()
    for (const stop of this.following.values()) stop.abort()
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
      relays.push({ bot: m.botName ?? botId, state: m.stopped ? 'stopped' : 'not starting' })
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

  /** Runs an edit on the selected bot's relay, then waits for the relay to restart. */
  async edited(botId: string, run: (url: string, token: string) => Promise<void>): Promise<View> {
    const bot = await this.selected(botId)
    const reach = await this.reach(bot)
    if (!reach) throw new RelayError('This bot has no running relay.', 'conflict')
    await run(reach.url, reach.token)
    await this.restarted(reach)
    this.notify()
    return this.viewFor(bot)
  }

  async localTranscription(botId: string) {
    const bot = await this.selected(botId)
    const reach = await this.reach(bot)
    if (reach?.kind !== 'local' || reach.instance?.orcaBotId !== botId) {
      throw new RelayError('Manage model files on the machine running this bot’s relay.', 'conflict')
    }
    const { transcription, editable } = await connectors(deps.sys.fetch, reach.url, reach.token)
    if (!transcription) throw new RelayError('Update this relay to manage transcription.', 'conflict')
    return { transcription, editable }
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
  async webhookBinding(botId: string, managed?: Managed) {
    const bot = await this.selected(botId)
    const reach = await this.reach(bot)
    if (reach?.kind !== 'local' || reach.instance?.orcaBotId !== botId ||
        (managed && !samePath(reach.instance.configFile, managed.configFile))) {
      throw new RelayError('Start this bot’s local relay to verify its webhook, or choose Keep webhook.', 'conflict')
    }
    const info = await connectors(deps.sys.fetch, reach.url, reach.token)
    return { reach, info }
  }

  async deleteBoundWebhook(botId: string, hookId: string, managed?: Managed): Promise<void> {
    let verified: Reach | undefined
    await deleteWebhook(deps.sys, botId, hookId, async () => {
      const { reach, info } = await this.webhookBinding(botId, managed)
      if (!info.webhook.configured || info.webhook.orcaHookId !== hookId) {
        throw new RelayError('The relay’s webhook changed. Refresh and try again.', 'conflict')
      }
      if (!managed && (!info.editable || info.settings.envManaged.some((key) => key.startsWith('RELAY_WEBHOOK')))) {
        throw new RelayError('The relay’s webhook settings cannot be cleared from this panel.', 'conflict')
      }
      verified = reach
    })
    if (managed || !verified) return
    try {
      await saveSettings(deps.sys.fetch, verified.url, verified.token, { clearOrcaHook: hookId })
      await this.restarted(verified)
      this.notify()
    } catch {
      throw new RelayError('Orca deleted the automation, but the relay’s URL could not be cleared. Replace it in Settings.', 'conflict')
    }
  }
}

let active: Relays | null = null

export default function activate(orca: OrcaWorkerApi): void {
  const relays = new Relays(orca)
  active = relays
  const changingWebhook = new Set<string>()
  const oneWebhookEdit = async <T>(botId: string, edit: () => Promise<T>): Promise<T> => {
    if (changingWebhook.has(botId)) throw new RelayError('Another webhook or relay change is in progress.', 'conflict')
    changingWebhook.add(botId)
    try {
      return await edit()
    } finally {
      changingWebhook.delete(botId)
    }
  }
  const managedOf = async (botId: string, what: string) => {
    const m = (await relays.managed())[botId]
    if (!m) throw new RelayError(`Only a relay this panel set up can be ${what} here.`, 'conflict')
    return m
  }

  orca.panels.handle('relay.view', () => relays.view())

  orca.panels.handle('relay.install', async ({ botId }) => {
    const bot = await relays.selected(botId)
    // An update replaces the program the plugin's relays run: stop those first (a running
    // program cannot be replaced on Windows), then start them again.
    const live = await instances(deps.sys)
    const running = Object.entries(await relays.managed()).filter(([, m]) =>
      live.some((i) => samePath(i.configFile, m.configFile))
    )
    for (const [id, m] of running) await relays.stop(id, m)
    try {
      await installBinary(deps.sys, await pluginVersion())
    } finally {
      for (const [id, m] of running) {
        try {
          await relays.start(id, m)
        } catch (err) {
          orca.log(`could not start the relay of bot ${id} again: ${message(err)}`)
        }
      }
    }
    if (running.some(([id]) => id === bot.id)) await relays.waitForLocal(bot.id)
    relays.notify()
    return relays.viewFor(bot)
  })

  orca.panels.handle('relay.create', async ({ botId, mode }) => {
    const bot = await relays.selected(botId)
    if ((await relays.reach(bot)) || (await relays.managed())[bot.id]) {
      throw new RelayError('This bot already has a relay.', 'conflict')
    }
    const bin = await relays.binary()
    const taken = [
      ...(await instances(deps.sys)).map((i) => Number(new URL(i.url).port)),
      ...Object.values(await relays.managed()).map((m) => m.port)
    ]
    const m = await createRelay(deps.sys, bin, bot, mode, taken)
    await setRecord(orca, MANAGED, bot.id, { ...m, botName: bot.name, stopped: false })
    if (mode === 'service') await installService(deps.sys, bin, m)
    else await relays.start(bot.id, m)
    await relays.waitForLocal(bot.id)
    relays.notify()
    return relays.viewFor(bot)
  })

  orca.panels.handle('relay.pair', async ({ botId, url }) => {
    const bot = await relays.selected(botId)
    const inst = (await instances(deps.sys)).find((i) => i.url === url)
    if (!inst) throw new RelayError('That relay is not running any more.', 'conflict')
    if (inst.orcaBotId && inst.orcaBotId !== bot.id) throw new RelayError('That relay serves another bot.', 'conflict')
    await saveSettings(deps.sys.fetch, inst.url, inst.token, { orcaBotId: bot.id, botName: bot.name })
    await relays.waitForLocal(bot.id)
    relays.notify()
    return relays.viewFor(bot)
  })

  orca.panels.handle('relay.linkRemote', async ({ botId, url, token }) => {
    const bot = await relays.selected(botId)
    const base = relayUrl(url)
    const secret = checkToken(token)
    // Only a relay that accepts the token is linked.
    await connectors(deps.sys.fetch, base, secret)
    await orca.secrets.set(tokenKey(bot.id), secret)
    await setRecord(orca, REMOTE, bot.id, { url: base })
    orca.log(`linked a remote relay to bot ${bot.id}`)
    return relays.viewFor(bot)
  })

  orca.panels.handle('relay.unlink', async ({ botId }) => {
    const bot = await relays.selected(botId)
    if ((await relays.managed())[bot.id]) {
      throw new RelayError('This panel set this relay up for the bot: stop it instead.', 'conflict')
    }
    const reach = await relays.reach(bot)
    if (reach?.kind === 'local') {
      await saveSettings(deps.sys.fetch, reach.url, reach.token, { orcaBotId: '' })
      await relays.restarted(reach)
    }
    await setRecord(orca, REMOTE, bot.id, null)
    await orca.secrets.delete(tokenKey(bot.id))
    relays.notify()
    return relays.viewFor(bot)
  })

  orca.panels.handle('relay.setMode', async ({ botId, mode }) => {
    const bot = await relays.selected(botId)
    const m = await managedOf(bot.id, 'switched')
    if (m.mode === mode) return relays.viewFor(bot)
    const bin = await relays.binary()
    await relays.stop(bot.id, m)
    if (m.mode === 'service') await uninstallService(deps.sys, bin, m)
    const next: Managed = { ...m, mode, botName: bot.name, stopped: false }
    await setRecord(orca, MANAGED, bot.id, next)
    if (mode === 'service') await installService(deps.sys, bin, next)
    else await relays.start(bot.id, next)
    await relays.waitForLocal(bot.id)
    relays.notify()
    return relays.viewFor(bot)
  })

  orca.panels.handle('relay.start', async ({ botId }) => {
    const bot = await relays.selected(botId)
    const m = await managedOf(bot.id, 'started')
    await setRecord(orca, MANAGED, bot.id, { ...m, botName: bot.name, stopped: false })
    await relays.start(bot.id, m)
    await relays.waitForLocal(bot.id)
    relays.notify()
    return relays.viewFor(bot)
  })

  orca.panels.handle('relay.stop', async ({ botId }) => {
    const bot = await relays.selected(botId)
    const m = await managedOf(bot.id, 'stopped')
    await relays.stop(bot.id, m)
    await setRecord(orca, MANAGED, bot.id, { ...m, botName: bot.name, stopped: true })
    relays.notify()
    return relays.viewFor(bot)
  })

  orca.panels.handle('relay.saveConnector', async (edit: ConnectorEdit): Promise<View> => {
    const { botId, ...rest } = edit
    if (rest.custom) {
      // A command line goes only to a relay on this machine, with its session token.
      const bot = await relays.selected(botId)
      if ((await relays.reach(bot))?.kind !== 'local') {
        throw new RelayError("A connector of your own is added on the relay's machine.", 'conflict')
      }
    }
    return relays.edited(botId, (url, token) => saveConnector(deps.sys.fetch, url, token, rest))
  })

  orca.panels.handle('relay.saveSettings', (edit: SettingsEdit): Promise<View> => {
    const { botId, ...rest } = edit
    if (rest.clearOrcaHook !== undefined) throw new RelayError('Use Delete webhook to clear a binding.', 'conflict')
    return oneWebhookEdit(botId, () => relays.edited(botId, (url, token) => saveSettings(deps.sys.fetch, url, token, rest)))
  })

  orca.panels.handle('relay.transcriptionHost', async ({ botId, directory }) => {
    const { transcription } = await relays.localTranscription(botId)
    return inspectTranscription(deps.sys, transcription, directory)
  })
  orca.panels.handle('relay.transcriptionAcceleration', async ({ botId }) => {
    const { transcription } = await relays.localTranscription(botId)
    return inspectAcceleration(deps.sys, transcription)
  })
  orca.panels.handle('relay.downloadModel', ({ botId, model, directory }) => relays.downloadModel(botId, model, directory))
  orca.panels.handle('relay.modelDownload', async ({ botId }) => {
    await relays.selected(botId)
    return relays.modelDownload(botId)
  })
  orca.panels.handle('relay.cancelModelDownload', async ({ botId }) => {
    await relays.selected(botId)
    return relays.cancelModel(botId)
  })

  orca.panels.handle('relay.removeConnector', ({ botId, id }) =>
    relays.edited(botId, (url, token) => removeConnector(deps.sys.fetch, url, token, id))
  )

  orca.panels.handle('relay.pairing', async ({ botId, id }) => {
    const bot = await relays.selected(botId)
    const reach = await relays.reach(bot)
    if (!reach) throw new RelayError('This bot has no running relay.', 'conflict')
    return pairing(deps.sys.fetch, reach.url, reach.token, id)
  })

  orca.panels.handle('relay.webhooks', async ({ botId }) => {
    const info = await listWebhooks(deps.sys, (await relays.selected(botId)).id)
    if (info.error) orca.log(`orca webhooks list failed: ${info.error}`)
    return info
  })

  orca.panels.handle('relay.deleteWebhook', ({ botId, hookId }) => oneWebhookEdit(botId, async () => {
    const bot = await relays.selected(botId)
    await relays.deleteBoundWebhook(botId, hookId)
    return relays.viewFor(bot)
  }))

  orca.panels.handle('relay.removeRelay', ({ botId, keepWebhook, expectedHookId }) => oneWebhookEdit(botId, async () => {
    const bot = await relays.selected(botId)
    const m = await managedOf(bot.id, 'removed')
    relays.removalPaths(m)
    let deleted = false
    if (keepWebhook !== true) {
      const { info } = await relays.webhookBinding(botId, m)
      if (info.webhook.configured) {
        if (!expectedHookId || info.webhook.orcaHookId !== expectedHookId) {
          throw new RelayError('Could not verify the relay’s webhook. Refresh or choose Keep webhook.', 'conflict')
        }
        await relays.deleteBoundWebhook(botId, expectedHookId, m)
        deleted = true
      } else if (expectedHookId !== null) {
        throw new RelayError('The relay’s webhook changed. Refresh and try again.', 'conflict')
      }
    }
    try {
      await relays.remove(bot.id, m)
    } catch (err) {
      if (deleted) throw new RelayError('Orca deleted the automation, but relay removal failed. Retry with Keep webhook selected.', 'conflict')
      throw err
    }
    await setRecord(orca, MANAGED, bot.id, null)
    orca.log(`removed the relay of bot ${bot.id} (${m.instance})`)
    relays.notify()
    return relays.viewFor(bot)
  }))

  orca.panels.handle('relay.test', async ({ botId }) => {
    const bot = await relays.selected(botId)
    const reach = await relays.reach(bot)
    if (!reach) throw new RelayError('This bot has no running relay.', 'conflict')
    const { via } = await sendTest(deps.sys.fetch, reach.url, reach.token)
    return { via }
  })

  orca.panels.handle('relay.invite', async ({ botId, id }) => {
    const bot = await relays.selected(botId)
    const reach = await relays.reach(bot)
    if (!reach) throw new RelayError('This bot has no running relay.', 'conflict')
    const invite = await createInvite(deps.sys.fetch, reach.url, reach.token, id)
    relays.notify()
    return invite
  })

  orca.panels.handle('relay.revokeInvite', async ({ botId, id, invite }) => {
    const bot = await relays.selected(botId)
    const reach = await relays.reach(bot)
    if (!reach) throw new RelayError('This bot has no running relay.', 'conflict')
    await revokeInvite(deps.sys.fetch, reach.url, reach.token, id, invite)
    return relays.viewFor(bot)
  })

  orca.panels.handle('relay.markRequest', async ({ botId, id, kind, request, action }) => {
    const bot = await relays.selected(botId)
    const reach = await relays.reach(bot)
    if (!reach) throw new RelayError('This bot has no running relay.', 'conflict')
    const body = action === 'forget' ? { kind, id: request, forget: true } : { kind, id: request, ignored: action === 'ignore' }
    await markRequest(deps.sys.fetch, reach.url, reach.token, id, body)
    return relays.viewFor(bot)
  })

  orca.panels.handle('relay.checkTelegram', ({ token }) => checkTelegramToken(deps.sys.fetch, String(token ?? '')))

  void relays.startAll()
  if (deps.statusEveryMs > 0) {
    // A relay that stops or fails without an event still shows in the status bar.
    statusTimer = setInterval(() => void relays.refreshStatus(), deps.statusEveryMs)
  }
}

let statusTimer: ReturnType<typeof setInterval> | null = null

/** Orca gives a stopping worker 2 s: relays run inside Orca stop with it. */
export async function deactivate(): Promise<void> {
  if (statusTimer) clearInterval(statusTimer)
  statusTimer = null
  await active?.stopAll()
  active = null
}
