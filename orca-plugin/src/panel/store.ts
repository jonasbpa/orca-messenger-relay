// The panel's state and everything it asks the worker. No DOM here: the view reads `state`
// and calls the actions; tests drive the same actions against a stand-in bridge.
import type { Bot, Connector, ConnectorEdit, LocalRelayBuild, NewInvite, Pairing, Preset, RelayMode, RequestItem, SettingsEdit, TokenCheck, View, WebhookInfo } from '../protocol'
import {
  changes,
  checkGroup,
  checkId,
  checkPerson,
  draftOf,
  groupsSupported,
  newId,
  secretProblem,
  splitCommand,
  takeSecret,
  webhookUrl,
  type Draft,
  type TabId
} from './logic'
import { webhookPrompt } from '../inbox'

/** What the store needs from Orca: the worker's requests and a link opener. */
export type Bridge = {
  request(name: string, input?: unknown, options?: { timeoutMs?: number }): Promise<unknown>
  openExternal?(url: string): Promise<unknown>
  /** Puts text on the clipboard; false when the frame may not. */
  copy?(text: string): Promise<boolean>
  localExecutableSelection?: boolean
  /** The panel's own small preferences (plugin storage). */
  prefs?: { get(key: string): Promise<unknown>; set(key: string, value: string): Promise<void> }
}

export type Toast = { tone: 'success' | 'danger' | 'info'; text: string; at: number }

export type State = {
  view: View | null
  tab: TabId
  relayUpgrade: { version: string; running: string } | null
  localBuildPath: string
  localBuild: LocalRelayBuild | null
  trustLocalBuild: boolean
  /** The action running now (its button shows a spinner; the others wait). */
  busy: string | null
  toast: Toast | null
  /** Edits not saved yet, by connector id. */
  drafts: Record<string, Draft>
  /** Adding Telegram: the pasted token and what Telegram said about it. */
  tgToken: string
  tgCheck: { status: 'idle' | 'checking' | 'ok' | 'bad'; text: string; for?: string }
  /** Replacing a saved Telegram token, by connector id. */
  tgReplace: string | null
  /** Adding WhatsApp: which connector. */
  waPreset: Preset
  pairing: Record<string, Pairing>
  setupMode: RelayMode
  remoteUrl: string
  remoteToken: string
  /** The webhook card's two fields, and what is wrong with each. */
  urlPaste: string
  urlNote: string | null
  secretPaste: string
  secretNote: string | null
  pendingWebhookUrl: string | null
  /** The webhook prompt was copied (this panel run). */
  asked: boolean
  /** Invites made in this panel run, by connector id (the code is shown only here). */
  invites: Record<string, NewInvite>
  /** The remove-relay confirmation is open. */
  confirmRemove: boolean
  /** The confirmation to delete the downloaded programs is open. */
  confirmProgram: boolean
  keepWebhook: boolean
  removeHookId?: string | null
  confirmWebhookId: string | null
  /** Replace was pressed on the saved signing secret: its field asks for the new one. */
  replaceSecret: boolean
  /** The saved webhook URL is being replaced: its field shows again. */
  replaceUrl: boolean
  /** The bot's webhooks in Orca, asked when the Settings tab opens. */
  hooks: { status: 'idle' | 'loading' | 'ready'; info: WebhookInfo | null }
  /** Adding a connector of your own. */
  custom: { open: boolean; id: string; channel: string; command: string; allowed: string; error: string | null }
  now: number
}

export const SLOW = { timeoutMs: 120000 }
const EDIT = { timeoutMs: 60000 }

export function initial(): State {
  return {
    view: null,
    tab: 'home',
    relayUpgrade: null,
    localBuildPath: '',
    localBuild: null,
    trustLocalBuild: false,
    busy: null,
    toast: null,
    drafts: {},
    tgToken: '',
    tgCheck: { status: 'idle', text: '' },
    tgReplace: null,
    waPreset: 'whatsmeow',
    pairing: {},
    setupMode: 'service',
    remoteUrl: 'http://127.0.0.1:7780',
    remoteToken: '',
    urlPaste: '',
    urlNote: null,
    secretPaste: '',
    secretNote: null,
    pendingWebhookUrl: null,
    custom: { open: false, id: '', channel: '', command: '', allowed: '', error: null },
    asked: false,
    invites: {},
    confirmRemove: false,
    confirmProgram: false,
    keepWebhook: false,
    confirmWebhookId: null,
    replaceSecret: false,
    replaceUrl: false,
    hooks: { status: 'idle', info: null },
    now: Date.now()
  }
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

const botKey = (v: View | null) => (v?.focus === 'bot' ? v.bot.id : (v?.focus ?? ''))

export class Store {
  state: State = initial()
  private listeners = new Set<() => void>()
  private request = 0

  constructor(private bridge: Bridge) {}

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  set(patch: Partial<State>): void {
    this.state = { ...this.state, ...patch }
    for (const fn of this.listeners) fn()
  }

  get bot(): Bot | null {
    const v = this.state.view
    return v?.focus === 'bot' ? v.bot : null
  }

  connector(id: string): Connector | undefined {
    const v = this.state.view
    return v?.focus === 'bot' && v.link ? v.relay?.connectors.find((c) => c.id === id) : undefined
  }

  /** Shows a worker answer unless a newer request started meanwhile; a new bot starts clean. */
  private show(next: View, mine: number): void {
    if (mine !== this.request) return
    if (botKey(this.state.view) !== botKey(next)) {
      const fresh = initial()
      this.set({ ...fresh, view: next, tab: 'home', toast: null })
      return
    }
    // Drafts of connectors that are gone, or saved with nothing typed since, drop.
    const drafts: Record<string, Draft> = {}
    const relay = next.focus === 'bot' && next.link ? next.relay : null
    for (const [id, d] of Object.entries(this.state.drafts)) {
      const c = relay?.connectors.find((x) => x.id === id)
      if (c && (Object.keys(changes(c, d)).length > 0 || d.personInput || d.groupInput)) drafts[id] = d
    }
    this.set({ view: next, drafts })
  }

  async refresh(): Promise<void> {
    const mine = ++this.request
    try {
      this.show((await this.bridge.request('relay.view')) as View, mine)
    } catch (err) {
      if (mine === this.request) this.set({ view: { focus: 'unknown', reason: message(err) } })
    }
  }

  /** A change the worker announced: refreshed unless an action runs (it refreshes itself). */
  changed(): void {
    if (!this.state.busy) void this.refresh()
  }

  toast(tone: Toast['tone'], text: string): void {
    this.set({ toast: { tone, text, at: Date.now() } })
  }

  /** Runs one worker request that answers with a view, with its button busy meanwhile. */
  async act(key: string, work: () => Promise<unknown>, done: string): Promise<boolean> {
    if (this.state.busy) return false
    this.set({ busy: key, toast: null })
    const mine = ++this.request
    try {
      const next = (await work()) as View
      this.show(next, mine)
      const failed = next.focus === 'bot' && next.link !== null && next.error !== null
      if (!failed && done) this.toast('success', done)
      return !failed
    } catch (err) {
      this.toast('danger', message(err))
      return false
    } finally {
      this.set({ busy: null })
    }
  }

  setTab(tab: TabId): void {
    this.set({ tab })
  }

  // --- Setting a relay up -------------------------------------------------------------------

  install(update: boolean): Promise<boolean> {
    const bot = this.bot
    if (!bot) return Promise.resolve(false)
    return this.act(
      'install',
      () => this.bridge.request('relay.install', { botId: bot.id }, SLOW),
      update ? 'orca-relay updated.' : 'orca-relay installed.'
    )
  }

  removeProgram(): Promise<boolean> {
    const bot = this.bot
    if (!bot) return Promise.resolve(false)
    this.set({ confirmProgram: false })
    return this.act('removeProgram', () => this.bridge.request('relay.removeProgram', { botId: bot.id }, SLOW), 'orca-relay removed from this computer.')
  }

  async checkRelayUpgrade(): Promise<void> {
    const bot = this.bot
    if (!bot || this.state.busy) return
    this.set({ busy: 'checkUpgrade', toast: null })
    try {
      const offer = await this.bridge.request('relay.checkUpgrade', { botId: bot.id }) as State['relayUpgrade']
      if (this.bot?.id !== bot.id) return
      if (offer) this.set({ relayUpgrade: offer })
      else this.toast('info', 'No compatible verified release is published for this computer yet.')
    } catch (err) {
      if (this.bot?.id === bot.id) this.toast('danger', message(err))
    } finally {
      if (this.bot?.id === bot.id) this.set({ busy: null })
    }
  }

  async upgradeRelay(): Promise<void> {
    const bot = this.bot
    const offer = this.state.relayUpgrade
    if (!bot || !offer || this.state.busy) return
    this.set({ relayUpgrade: null })
    await this.act('upgrade', () => this.bridge.request('relay.upgrade', { botId: bot.id, ...offer }, SLOW),
      `${bot.name}’s relay is running on v${offer.version}.`)
  }

  get canSelectLocalBuild(): boolean {
    return this.bridge.localExecutableSelection === true
  }

  async reviewLocalBuild(): Promise<void> {
    const bot = this.bot
    if (!bot || this.state.busy || !this.canSelectLocalBuild || !this.state.localBuildPath.trim()) return
    this.set({ busy: 'reviewLocalBuild', toast: null, trustLocalBuild: false })
    try {
      const offer = await this.bridge.request('relay.reviewLocalBuild', { botId: bot.id, path: this.state.localBuildPath }) as LocalRelayBuild
      if (this.bot?.id === bot.id) this.set({ localBuild: offer })
    } catch (err) {
      if (this.bot?.id === bot.id) this.toast('danger', message(err))
    } finally {
      if (this.bot?.id === bot.id) this.set({ busy: null })
    }
  }

  /** The system's file dialog for the build, then the same review (path and SHA-256). */
  async chooseLocalBuild(): Promise<void> {
    const bot = this.bot
    if (!bot || this.state.busy || !this.canSelectLocalBuild) return
    this.set({ busy: 'chooseLocalBuild', toast: null })
    let picked: { path: string | null; supported: boolean } | null = null
    try {
      picked = await this.bridge.request('relay.pickLocalBuild', { botId: bot.id }, SLOW) as { path: string | null; supported: boolean }
    } catch (err) {
      if (this.bot?.id === bot.id) this.toast('danger', message(err))
    } finally {
      if (this.bot?.id === bot.id) this.set({ busy: null })
    }
    if (!picked || this.bot?.id !== bot.id) return
    if (!picked.supported) {
      this.toast('info', 'This computer has no file dialog Orca can open. Paste the path instead.')
      return
    }
    if (!picked.path) return
    this.set({ localBuildPath: picked.path })
    await this.reviewLocalBuild()
  }

  async useLocalBuild(): Promise<void> {
    const bot = this.bot
    const offer = this.state.localBuild
    if (!bot || !offer || !this.state.trustLocalBuild || this.state.busy || !this.canSelectLocalBuild) return
    this.set({ localBuild: null, trustLocalBuild: false })
    await this.act('upgrade', () => this.bridge.request('relay.useLocalBuild', {
      botId: bot.id, reviewId: offer.reviewId, trusted: true
    }, SLOW), `${bot.name}’s relay is running on the selected build.`)
  }

  create(): Promise<boolean> {
    const bot = this.bot
    if (!bot) return Promise.resolve(false)
    return this.act(
      'create',
      () => this.bridge.request('relay.create', { botId: bot.id, mode: this.state.setupMode }, SLOW),
      'Relay set up and running.'
    )
  }

  pair(url: string): Promise<boolean> {
    const bot = this.bot
    if (!bot) return Promise.resolve(false)
    return this.act(`pair:${url}`, () => this.bridge.request('relay.pair', { botId: bot.id, url }, SLOW), `Relay linked to ${bot.name}.`)
  }

  async linkRemote(): Promise<boolean> {
    const bot = this.bot
    if (!bot) return false
    const ok = await this.act(
      'remote',
      () => this.bridge.request('relay.linkRemote', { botId: bot.id, url: this.state.remoteUrl, token: this.state.remoteToken }),
      'Relay linked.'
    )
    if (ok) this.set({ remoteToken: '' })
    return ok
  }

  unlink(): Promise<boolean> {
    const bot = this.bot
    if (!bot) return Promise.resolve(false)
    return this.act('unlink', () => this.bridge.request('relay.unlink', { botId: bot.id }, SLOW), 'Relay unlinked.')
  }

  start(): Promise<boolean> {
    const bot = this.bot
    if (!bot) return Promise.resolve(false)
    return this.act('start', () => this.bridge.request('relay.start', { botId: bot.id }, SLOW), 'Relay started.')
  }

  stop(): Promise<boolean> {
    const bot = this.bot
    if (!bot) return Promise.resolve(false)
    return this.act('stop', () => this.bridge.request('relay.stop', { botId: bot.id }, SLOW), 'Relay stopped.')
  }

  setMode(mode: RelayMode): Promise<boolean> {
    const bot = this.bot
    if (!bot) return Promise.resolve(false)
    return this.act(
      `mode:${mode}`,
      () => this.bridge.request('relay.setMode', { botId: bot.id, mode }, SLOW),
      mode === 'service' ? 'The relay now runs at logon.' : 'The relay now runs inside Orca.'
    )
  }

  // --- Channels -----------------------------------------------------------------------------

  private save(key: string, edit: Omit<ConnectorEdit, 'botId'>, done: string): Promise<boolean> {
    const bot = this.bot
    if (!bot) return Promise.resolve(false)
    return this.act(key, () => this.bridge.request('relay.saveConnector', { botId: bot.id, ...edit }, EDIT), done)
  }

  draft(c: Connector): Draft {
    return this.state.drafts[c.id] ?? draftOf(c)
  }

  edit(c: Connector, patch: Partial<Draft>): void {
    this.set({ drafts: { ...this.state.drafts, [c.id]: { ...this.draft(c), ...patch } } })
  }

  discard(c: Connector): void {
    const { [c.id]: _gone, ...rest } = this.state.drafts
    this.set({ drafts: rest })
  }

  /** Adds the typed person (or several, pasted) to the draft, checked. */
  addPerson(c: Connector): void {
    const d = this.draft(c)
    const entries = d.personInput.split(/[\n,;]+/).map((s) => s.trim()).filter(Boolean)
    if (entries.length === 0) return
    const added = [...d.allowed]
    for (const e of entries) {
      const r = checkPerson(c.channel, e)
      if ('error' in r) {
        this.edit(c, { personError: r.error })
        return
      }
      if (!added.includes(r.value)) added.push(r.value)
    }
    this.edit(c, { allowed: added, personInput: '', personError: null })
  }

  removePerson(c: Connector, value: string): void {
    this.edit(c, { allowed: this.draft(c).allowed.filter((x) => x !== value) })
  }

  addGroup(c: Connector): void {
    const d = this.draft(c)
    const r = checkGroup(c.channel, d.groupInput)
    if ('error' in r) {
      this.edit(c, { groupError: r.error })
      return
    }
    this.edit(c, { groups: d.groups.includes(r.value) ? d.groups : [...d.groups, r.value], groupInput: '', groupError: null })
  }

  toggleGroup(c: Connector, id: string, on: boolean): void {
    const groups = this.draft(c).groups
    this.edit(c, { groups: on ? [...groups.filter((g) => g !== id), id] : groups.filter((g) => g !== id) })
  }

  async saveDraft(c: Connector): Promise<boolean> {
    const d = this.state.drafts[c.id]
    if (!d) return false
    const edit = changes(c, d)
    if (Object.keys(edit).length === 0) return true
    return this.save(`save:${c.id}`, { id: c.id, ...edit }, 'Saved. The relay restarted its channels.')
  }

  setEnabled(c: Connector, enabled: boolean): Promise<boolean> {
    return this.save(`enable:${c.id}`, { id: c.id, enabled }, `${c.id} turned ${enabled ? 'on' : 'off'}.`)
  }

  remove(c: Connector): Promise<boolean> {
    const bot = this.bot
    if (!bot) return Promise.resolve(false)
    return this.act(
      `remove:${c.id}`,
      () => this.bridge.request('relay.removeConnector', { botId: bot.id, id: c.id }, EDIT),
      `${c.id} removed.`
    )
  }

  /** Checks a Telegram token with Telegram; `for` names the connector being replaced, or `new`. */
  async checkTelegram(token: string, target: string): Promise<boolean> {
    const t = token.trim()
    if (!t) {
      this.set({ tgCheck: { status: 'idle', text: '' } })
      return false
    }
    this.set({ tgCheck: { status: 'checking', text: 'Checking with Telegram...', for: target } })
    try {
      const r = (await this.bridge.request('relay.checkTelegram', { token: t })) as TokenCheck
      if (this.state.tgToken.trim() !== t) return false
      this.set({
        tgCheck: r.ok
          ? { status: 'ok', text: `@${r.username} (${r.name})`, for: target }
          : { status: 'bad', text: r.reason, for: target }
      })
      return r.ok
    } catch (err) {
      this.set({ tgCheck: { status: 'bad', text: message(err), for: target } })
      return false
    }
  }

  async addTelegram(): Promise<boolean> {
    const v = this.state.view
    if (v?.focus !== 'bot' || !v.link || !v.relay) return false
    const token = this.state.tgToken.trim()
    const ok = await this.save(
      'add:telegram',
      { id: newId('telegram', v.relay.connectors), preset: 'telegram', token, allowed: [], enabled: true, autoLeave: true },
      'Telegram connected. Now add who may talk to the bot.'
    )
    if (ok) this.set({ tgToken: '', tgCheck: { status: 'idle', text: '' } })
    return ok
  }

  async replaceToken(c: Connector): Promise<boolean> {
    const token = this.state.tgToken.trim()
    const ok = await this.save(`token:${c.id}`, { id: c.id, token }, 'Bot token replaced.')
    if (ok) this.set({ tgToken: '', tgReplace: null, tgCheck: { status: 'idle', text: '' } })
    return ok
  }

  addWhatsApp(): Promise<boolean> {
    const v = this.state.view
    if (v?.focus !== 'bot' || !v.link || !v.relay) return Promise.resolve(false)
    return this.save(
      'add:whatsapp',
      { id: newId('whatsapp', v.relay.connectors), preset: this.state.waPreset, allowed: [], enabled: true, autoLeave: true },
      'WhatsApp added. Scan the QR code to link the phone.'
    )
  }

  async loadPairing(id: string): Promise<void> {
    const bot = this.bot
    if (!bot) return
    try {
      const p = (await this.bridge.request('relay.pairing', { botId: bot.id, id })) as Pairing
      this.set({ pairing: { ...this.state.pairing, [id]: p } })
    } catch {
      // The next poll tries again; the connector's own state still shows.
    }
  }

  // --- Custom connectors --------------------------------------------------------------------

  async addCustom(): Promise<boolean> {
    const v = this.state.view
    if (v?.focus !== 'bot' || !v.link || !v.relay) return false
    const f = this.state.custom
    const id = f.id.trim()
    const channel = f.channel.trim().toLowerCase()
    const command = splitCommand(f.command)
    const error =
      checkId(id, v.relay.connectors) ??
      (!/^[a-z0-9_-]{1,40}$/.test(channel) ? 'Channel: lowercase letters, digits, - or _.' : null) ??
      (command.length === 0 ? 'Command: the program that runs the connector, and its arguments.' : null)
    if (error) {
      this.set({ custom: { ...f, error } })
      return false
    }
    const allowed: string[] = []
    for (const e of f.allowed.split(/[\n,;]+/).map((s) => s.trim()).filter(Boolean)) {
      const r = checkPerson(channel, e)
      if ('error' in r) {
        this.set({ custom: { ...f, error: `Who may talk: ${r.error}` } })
        return false
      }
      allowed.push(r.value)
    }
    const ok = await this.save('add:custom', { id, custom: { channel, command }, allowed, enabled: true }, `${id} added.`)
    if (ok) this.set({ custom: { open: false, id: '', channel: '', command: '', allowed: '', error: null } })
    return ok
  }

  // --- Settings and webhook -----------------------------------------------------------------

  saveSettings(key: string, edit: Omit<SettingsEdit, 'botId'>, done: string, botId = this.bot?.id): Promise<boolean> {
    if (!botId || this.bot?.id !== botId) return Promise.resolve(false)
    return this.act(key, () => this.bridge.request('relay.saveSettings', { botId, ...edit }, SLOW), done)
  }

  /** A panel preference of the selected bot (null when unset or unavailable). */
  async pref(name: string, botId: string): Promise<string | null> {
    const value = await this.bridge.prefs?.get(`panel:${name}:${botId}`).catch(() => null)
    return typeof value === 'string' ? value : null
  }

  async setPref(name: string, botId: string, value: string): Promise<void> {
    await this.bridge.prefs?.set(`panel:${name}:${botId}`, value).catch(() => undefined)
  }

  /** Copies a prompt for an agent; true when it is on the clipboard. */
  async copyAgentPrompt(text: string): Promise<boolean> {
    const bot = this.bot
    if (!bot) return false
    const ok = (await this.bridge.copy?.(text)) ?? false
    this.toast(ok ? 'success' : 'danger', ok ? `Prompt copied: paste it into ${bot.name}’s chat or another agent.` : 'Could not copy the prompt.')
    return ok
  }

  transcriptionRequest(name: string, botId: string, input: Record<string, string> = {}): Promise<unknown> {
    if (this.bot?.id !== botId) return Promise.reject(new Error('Another bot is selected.'))
    return this.bridge.request(name, { botId, ...input }, SLOW)
  }

  /** A new URL stays in this panel until the owner chooses how the relay should sign. */
  async pasteWebhookUrl(text: string): Promise<boolean> {
    const { rest, secret } = takeSecret(text)
    if (secret) this.set({ secretPaste: secret, secretNote: secretProblem(secret) })
    const url = webhookUrl(rest)
    if (!url) {
      this.set({ urlPaste: rest, urlNote: rest ? 'The webhook URL starts with https://.' : null })
      return false
    }
    this.set({ pendingWebhookUrl: url, urlPaste: '', urlNote: null, toast: null })
    return this.state.secretPaste ? this.pasteSecret(this.state.secretPaste) : true
  }

  /** The secret saves at once, or waits in its field for the URL it belongs to. */
  async pasteSecret(text: string): Promise<boolean> {
    const secret = text.trim()
    const problem = secretProblem(secret)
    this.set({ secretPaste: secret, secretNote: problem })
    if (!secret || problem) return false
    const v = this.state.view
    const configured = v?.focus === 'bot' && !!v.link && !!v.relay?.webhook.configured
    if (!this.state.pendingWebhookUrl && (!configured || this.state.replaceUrl)) return true
    return this.activateWebhook(secret)
  }

  async activateWebhook(signingKey: string): Promise<boolean> {
    const url = this.state.pendingWebhookUrl
    if (!url && !signingKey) return false
    const botId = this.bot?.id
    const ok = await this.saveSettings(
      'webhook',
      { ...(url ? { webhookUrl: url } : {}), webhookSigningKey: signingKey },
      url ? 'Webhook URL saved.' : 'Signing secret saved: calls are signed now.'
    )
    if (ok && this.bot?.id === botId) {
      this.closeWebhookFields()
      // The automation behind a new URL may be newer than the list step 1 shows: ask Orca again.
      if (url) this.set({ hooks: { status: 'idle', info: this.state.hooks.info } })
    }
    return ok
  }

  /** Empties the webhook card's fields and drops a URL that is not saved yet. */
  closeWebhookFields(open: { replaceUrl?: boolean; replaceSecret?: boolean } = {}): void {
    this.set({
      pendingWebhookUrl: null, urlPaste: '', urlNote: null, secretPaste: '', secretNote: null,
      replaceUrl: false, replaceSecret: false, ...open
    })
  }

  async loadWebhooks(): Promise<void> {
    const bot = this.bot
    if (!bot || this.state.hooks.status === 'loading') return
    this.set({ hooks: { status: 'loading', info: this.state.hooks.info } })
    try {
      const info = (await this.bridge.request('relay.webhooks', { botId: bot.id })) as WebhookInfo
      if (this.bot?.id === bot.id) this.set({ hooks: { status: 'ready', info } })
    } catch (err) {
      if (this.bot?.id === bot.id) this.set({ hooks: { status: 'ready', info: { available: false, hooks: [], error: message(err) } } })
    }
  }

  /** Runs a worker request that answers with no view, with its button busy meanwhile. */
  private async run<T>(key: string, work: () => Promise<T>): Promise<T | null> {
    if (this.state.busy) return null
    this.set({ busy: key, toast: null })
    try {
      return await work()
    } catch (err) {
      this.toast('danger', message(err))
      return null
    } finally {
      this.set({ busy: null })
    }
  }

  /** Copies the prompt that has the bot make its webhook (the owner pastes it into its chat). */
  async copyPrompt(): Promise<void> {
    const bot = this.bot
    if (!bot) return
    const ok = (await this.bridge.copy?.(webhookPrompt(bot.name))) ?? false
    if (ok) this.set({ asked: true })
    this.toast(ok ? 'success' : 'danger', ok ? `Prompt copied: paste it into ${bot.name}'s chat.` : 'Could not copy the prompt.')
  }

  /** A one-time invite for a channel; its link (or code) shows until the panel closes. */
  async makeInvite(c: Connector): Promise<boolean> {
    const bot = this.bot
    if (!bot) return false
    const invite = (await this.run(`invite:${c.id}`, () =>
      this.bridge.request('relay.invite', { botId: bot.id, id: c.id }, EDIT)
    )) as NewInvite | null
    if (!invite) return false
    this.set({ invites: { ...this.state.invites, [c.id]: invite } })
    await this.refresh()
    return true
  }

  revokeInvite(c: Connector, invite: string): Promise<boolean> {
    const bot = this.bot
    if (!bot) return Promise.resolve(false)
    return this.act(`revoke:${invite}`, () => this.bridge.request('relay.revokeInvite', { botId: bot.id, id: c.id, invite }, EDIT), 'Invite revoked.')
  }

  /** Lets a request in: a person joins who may talk; a group joins the allowed groups (with
   *  groups turned on, only when mentioned, if they were off). */
  allowRequest(c: Connector, r: RequestItem): Promise<boolean> {
    if (r.kind === 'person') {
      const allowed = c.allowed.includes(r.id) ? c.allowed : [...c.allowed, r.id]
      return this.save(`allow:${r.id}`, { id: c.id, allowed }, `${r.name ?? r.id} may talk to the bot now.`)
    }
    const allowedGroups = c.groups.allowed.includes(r.id) ? c.groups.allowed : [...c.groups.allowed, r.id]
    return this.save(
      `allow:${r.id}`,
      { id: c.id, allowedGroups, ...(groupsSupported(c) && c.groups.mode === 'off' ? { groups: 'mentions' as const } : {}) },
      `${r.name ?? 'The group'} is allowed now.`
    )
  }

  markRequest(c: Connector, r: RequestItem, action: 'ignore' | 'unignore' | 'forget'): Promise<boolean> {
    const bot = this.bot
    if (!bot) return Promise.resolve(false)
    return this.act(
      `mark:${r.id}`,
      () => this.bridge.request('relay.markRequest', { botId: bot.id, id: c.id, kind: r.kind, request: r.id, action }, EDIT),
      action === 'ignore' ? 'Ignored: it stays quiet.' : action === 'unignore' ? 'Back in the requests.' : 'Forgotten.'
    )
  }

  setAutoLeave(c: Connector, on: boolean): Promise<boolean> {
    return this.save(`autoleave:${c.id}`, { id: c.id, autoLeave: on }, on ? 'The bot leaves groups you have not allowed.' : 'Auto-leave is off.')
  }

  /** Removes the relay the panel set up for this bot (after the owner confirmed). */
  askRemove(): void {
    const v = this.state.view
    const webhook = v?.focus === 'bot' && v.link ? v.relay?.webhook : undefined
    const removeHookId = webhook?.configured ? webhook.orcaHookId ?? undefined : webhook ? null : undefined
    this.set({ confirmRemove: true, keepWebhook: false, removeHookId })
  }

  async removeRelay(): Promise<boolean> {
    const bot = this.bot
    if (!bot) return false
    const { keepWebhook, removeHookId } = this.state
    const ok = await this.act(
      'removeRelay',
      () => this.bridge.request('relay.removeRelay', { botId: bot.id, keepWebhook, expectedHookId: removeHookId }, SLOW),
      `The relay was removed from ${bot.name}.`
    )
    if (ok && this.bot?.id === bot.id) this.set({ confirmRemove: false, tab: 'home' })
    return ok
  }

  async deleteWebhook(): Promise<boolean> {
    const bot = this.bot
    const hookId = this.state.confirmWebhookId
    if (!bot || !hookId) return false
    const ok = await this.act('deleteWebhook', () => this.bridge.request('relay.deleteWebhook', { botId: bot.id, hookId }, SLOW), 'Webhook automation deleted.')
    if (this.bot?.id === bot.id) {
      this.set({ confirmWebhookId: null })
      await this.loadWebhooks()
    }
    return ok
  }

  /** Sends a test message through the path messages take now. */
  async sendTest(): Promise<boolean> {
    const bot = this.bot
    if (!bot || this.state.pendingWebhookUrl) return false
    const r = (await this.run('test', () => this.bridge.request('relay.test', { botId: bot.id }, SLOW))) as { via?: string } | null
    if (!r) return false
    this.toast('success', r.via === 'webhook' ? `Test sent to ${bot.name}'s webhook.` : `Test kept for ${bot.name}: it arrives once the webhook is set.`)
    return true
  }

  /** Stops signing webhook calls (the relay forgets the secret Orca made). */
  async removeSecret(): Promise<boolean> {
    const ok = await this.saveSettings('secret', { webhookSigningKey: '' }, `Signing secret removed. Remove it from the webhook in Orca too, or Orca refuses the relay's calls.`)
    if (ok) this.set({ replaceSecret: false })
    return ok
  }

  async copy(text: string, what: string): Promise<void> {
    const ok = (await this.bridge.copy?.(text)) ?? false
    this.toast(ok ? 'success' : 'danger', ok ? `${what} copied.` : `Could not copy: select it and press Ctrl+C.`)
  }

  open(url: string): void {
    void this.bridge.openExternal?.(url)
  }
}
