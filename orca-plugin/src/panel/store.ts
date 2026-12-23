// The panel's state and everything it asks the worker. No DOM here: the view reads `state`
// and calls the actions; tests drive the same actions against a stand-in bridge.
import type { Bot, Connector, ConnectorEdit, ConnectorSetting, Job, LeftRelay, LocalRelayBuild, NewInvite, Pairing, Preset, Problem, RelayMode, RequestItem, Review, ReviewAnswer, SettingsEdit, TokenCheck, View, WebhookInfo } from '../protocol'
import {
  changes,
  checkChannel,
  checkGroup,
  checkPerson,
  emptyDraft,
  groupsSupported,
  hasChanges,
  newId,
  secretProblem,
  settingValue,
  splitCommand,
  commandText,
  takeSecret,
  titleOf,
  webhookUrl,
  without,
  type Draft,
  type TabId
} from './logic'
import { webhookPrompt } from '../inbox'
import { plain } from '../plain'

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

/** `stays`: until dismissed, as errors do. */
export type Toast = { tone: 'success' | 'danger' | 'info'; text: string; at: number; stays?: boolean }

/** How a change that saves by itself is doing. */
export type SaveState = 'idle' | 'pending' | 'saving' | 'saved' | 'error'
export type SavePart = 'people' | 'groups' | 'settings'

/** Adding a connector of the owner's own, or looking at a changed one again. */
export type Adding = {
  path: string
  args: string
  /** This computer has no file dialog: the path is typed. */
  typed: boolean
  /** The connector being reviewed again; null while adding one. */
  again: string | null
  review: Review | null
  id: string
  channel: string
  /** A login from an earlier time is still on disk. */
  returning: boolean
  trusted: boolean
  job: Job | null
  problem: Problem | null
}

const ADDING: Adding = {
  path: '', args: '', typed: false, again: null, review: null, id: '', channel: '', returning: false, trusted: false, job: null, problem: null
}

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
  /** Changes the relay has not answered yet, and what is being typed, by connector id. */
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
  /** The relay without a bot whose removal is being confirmed, by bot ID. */
  confirmLeft: string | null
  /** The step the last attempt failed at and what is left, shown in the confirmation. */
  removeError: string | null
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
  adding: Adding
  /** The mark next to what saves by itself, by `<connector id>:<part>`. */
  saves: Record<string, SaveState>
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
    adding: ADDING,
    saves: {},
    asked: false,
    invites: {},
    confirmRemove: false,
    confirmLeft: null,
    removeError: null,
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

/** An error of Orca itself, from passing a request or its answer on, in words that say what it means. */
function refusal(name: string, err: unknown): unknown {
  const text = message(err)
  if (/^(input|name|timeoutMs)\b[^:]*: /.test(text)) {
    return new Error(`Orca refused this request of the panel before it ran, so nothing was changed. This is a fault in the plugin: please report it (${name}, ${text}).`)
  }
  if (/answered with a non-JSON value|malformed plugin\.request/.test(text)) {
    return new Error(`Orca could not pass on the answer, so this may have worked: check what the panel shows now before you try again. This is a fault in the plugin: please report it (${name}).`)
  }
  return err
}

const botKey = (v: View | null) => (v?.focus === 'bot' ? v.bot.id : (v?.focus ?? ''))

export class Store {
  state: State = initial()
  private listeners = new Set<() => void>()
  private request = 0
  /** The changes on their way, by `<bot id>:<connector id>`. */
  private saving = new Map<string, Draft>()

  private bridge: Bridge

  constructor(bridge: Bridge, private wait = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))) {
    this.bridge = { ...bridge, request: (name, input, options) => bridge.request(name, plain(input), options).catch((err) => { throw refusal(name, err) }) }
  }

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
      const lost = this.unsent()
      const fresh = initial()
      this.set({ ...fresh, view: next, tab: 'home', toast: null })
      // The worker only takes changes for the selected bot.
      if (lost) this.toast('danger', `The last change for ${lost} was not saved: another bot was selected.`)
      return
    }
    // Drafts of connectors that are gone, or with nothing left to save or typed, drop. One being
    // saved stays: this view may be from before the save, when an undo looks like no change.
    const drafts: Record<string, Draft> = {}
    const relay = next.focus === 'bot' && next.link ? next.relay : null
    for (const [id, d] of Object.entries(this.state.drafts)) {
      const c = relay?.connectors.find((x) => x.id === id)
      if (this.saving.has(`${this.bot?.id}:${id}`)) drafts[id] = d
      else if (c && (Object.keys(changes(c, d)).length > 0 || d.personInput || d.groupInput)) drafts[id] = d
    }
    this.set({ view: next, drafts })
  }

  /** The bot a change still waits for while an earlier one is on its way, if any. */
  private unsent(): string | null {
    const bot = this.bot
    const waiting = Object.entries(this.state.drafts).some(([id, d]) => {
      const c = this.connector(id)
      const sent = this.saving.get(`${bot?.id}:${id}`)
      return !!c && !!sent && Object.keys(changes(c, without(d, sent))).length > 0
    })
    return waiting && bot ? bot.name : null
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

  /** Removes the logon service a failed switch left behind. */
  removeLeftService(): Promise<boolean> {
    const bot = this.bot
    if (!bot) return Promise.resolve(false)
    return this.act('leftService', () => this.bridge.request('relay.setMode', { botId: bot.id, mode: 'orca' }, SLOW), 'The logon service was removed.')
  }

  /** Registers the logon service of a relay that runs without one. */
  registerService(): Promise<boolean> {
    const bot = this.bot
    if (!bot) return Promise.resolve(false)
    return this.act('registerService', () => this.bridge.request('relay.setMode', { botId: bot.id, mode: 'service' }, SLOW), 'The relay starts at logon now.')
  }

  // --- Channels -----------------------------------------------------------------------------

  private save(key: string, edit: Omit<ConnectorEdit, 'botId'>, done: string): Promise<boolean> {
    const bot = this.bot
    if (!bot) return Promise.resolve(false)
    return this.act(key, () => this.bridge.request('relay.saveConnector', { botId: bot.id, ...edit }, EDIT), done)
  }

  draft(c: Connector): Draft {
    return this.state.drafts[c.id] ?? emptyDraft()
  }

  /** What is being typed for a connector (nothing is saved). */
  type(c: Connector, patch: Partial<Pick<Draft, 'personInput' | 'personError' | 'groupInput' | 'groupError'>>): void {
    this.set({ drafts: { ...this.state.drafts, [c.id]: { ...this.draft(c), ...patch } } })
  }

  /** Changes people or groups, and saves at once. */
  private change(c: Connector, part: SavePart, patch: Partial<Draft>): Promise<boolean> {
    this.set({ drafts: { ...this.state.drafts, [c.id]: { ...this.draft(c), ...patch } } })
    return this.saveDraft(c.id, part)
  }

  private mark(id: string, part: SavePart, state: SaveState): void {
    const key = `${id}:${part}`
    this.set({ saves: { ...this.state.saves, [key]: state } })
    if (state !== 'saved') return
    void this.wait(2500).then(() => {
      if (this.state.saves[key] === 'saved') this.set({ saves: { ...this.state.saves, [key]: 'idle' } })
    })
  }

  /**
   * Sends what changed on a connector. One save at a time per connector: what changes meanwhile
   * goes in the next one. A save belongs to the bot it was made for, also when another bot is
   * selected before it ends.
   */
  private async saveDraft(id: string, part: SavePart): Promise<boolean> {
    const bot = this.bot
    if (!bot) return false
    const key = `${bot.id}:${id}`
    this.mark(id, part, 'saving')
    if (this.saving.has(key)) return true
    this.saving.set(key, this.state.drafts[id] ?? emptyDraft())
    const parts = new Set<SavePart>([part])
    let ok = true
    try {
      for (;;) {
        const c = this.connector(id)
        const sent = this.state.drafts[id]
        const edit = c && sent && this.bot?.id === bot.id ? changes(c, sent) : {}
        if (!c || !sent || Object.keys(edit).length === 0) break
        this.saving.set(key, sent)
        if (edit.addAllowed || edit.removeAllowed) parts.add('people')
        if (edit.addGroups || edit.removeGroups || edit.groups || edit.groupSenders) parts.add('groups')
        const saved = await this.quietly(bot, () => this.bridge.request('relay.saveConnector', { botId: bot.id, id, ...edit }, EDIT))
        ok &&= saved
        if (this.bot?.id !== bot.id) return ok
        // Saved, or refused: either way the relay's own answer is what shows now.
        const now = this.state.drafts[id]
        if (now) this.set({ drafts: { ...this.state.drafts, [id]: without(now, sent) } })
      }
      const left = this.state.drafts[id]
      if (left && this.bot?.id === bot.id) {
        // Without the connector to compare with, a change still waiting could not be sent.
        if (ok && !this.connector(id) && hasChanges(left)) {
          ok = false
          this.toast('danger', 'The last change was not saved: the relay did not show its channels.')
        }
        // What is left says what the relay already has; only typed text stays.
        const { personInput, personError, groupInput, groupError } = left
        this.set({ drafts: { ...this.state.drafts, [id]: { ...emptyDraft(), personInput, personError, groupInput, groupError } } })
      }
    } finally {
      this.saving.delete(key)
    }
    if (this.bot?.id === bot.id) for (const p of parts) this.mark(id, p, ok ? 'saved' : 'error')
    return ok
  }

  /** Runs a save that leaves the rest of the panel usable; an error shows as a message. */
  private async quietly(bot: Bot, work: () => Promise<unknown>): Promise<boolean> {
    const mine = ++this.request
    try {
      const next = (await work()) as View
      if (this.bot?.id !== bot.id) return true
      // Something newer was asked meanwhile, maybe before this was saved: ask again. The answer
      // shows until then, so what comes next is never compared with a view from before the save.
      if (mine === this.request) this.show(next, mine)
      else {
        this.set({ view: next })
        await this.refresh()
      }
      return true
    } catch (err) {
      this.toast('danger', this.bot?.id === bot.id ? message(err) : `A change for ${bot.name} was not saved: ${message(err)}`)
      return false
    }
  }

  /** Allows the typed person (or several, pasted), checked first. */
  addPerson(c: Connector): Promise<boolean> {
    const d = this.draft(c)
    const people = { ...d.people }
    const entries = d.personInput.split(/[\n,;]+/).map((s) => s.trim()).filter(Boolean)
    if (entries.length === 0) return Promise.resolve(false)
    for (const e of entries) {
      const r = checkPerson(c.channel, e, c.custom?.people)
      if ('error' in r) {
        this.type(c, { personError: r.error })
        return Promise.resolve(false)
      }
      people[r.value] = true
    }
    return this.change(c, 'people', { people, personInput: '', personError: null })
  }

  removePerson(c: Connector, value: string): Promise<boolean> {
    return this.change(c, 'people', { people: { ...this.draft(c).people, [value]: false } })
  }

  addGroup(c: Connector): Promise<boolean> {
    const d = this.draft(c)
    const r = c.custom?.groupIds ? checkPerson(c.channel, d.groupInput, c.custom.groupIds) : checkGroup(c.channel, d.groupInput)
    if ('error' in r) {
      this.type(c, { groupError: r.error })
      return Promise.resolve(false)
    }
    return this.change(c, 'groups', { groups: { ...d.groups, [r.value]: true }, groupInput: '', groupError: null })
  }

  toggleGroup(c: Connector, id: string, on: boolean): Promise<boolean> {
    return this.change(c, 'groups', { groups: { ...this.draft(c).groups, [id]: on } })
  }

  setGroupMode(c: Connector, groupMode: Draft['groupMode']): Promise<boolean> {
    return this.change(c, 'groups', { groupMode })
  }

  setAnyone(c: Connector, anyone: boolean): Promise<boolean> {
    return this.change(c, 'groups', { anyone })
  }

  /** Saves one of a connector's own settings; what is wrong with it, or null once it is saved. */
  async saveSetting(c: Connector, setting: ConnectorSetting, raw: string | boolean): Promise<string | null> {
    const bot = this.bot
    if (!bot) return null
    const checked = typeof raw === 'boolean' ? { value: raw } : settingValue(setting, raw)
    if ('error' in checked) return checked.error
    this.mark(c.id, 'settings', 'saving')
    const settings = { [setting.key]: checked.value }
    const ok = await this.quietly(bot, () => this.bridge.request('relay.saveConnector', { botId: bot.id, id: c.id, settings }, EDIT))
    if (this.bot?.id === bot.id) this.mark(c.id, 'settings', ok ? 'saved' : 'error')
    return ok ? null : 'Not saved.'
  }

  /** The system's dialog for a folder or a file; null when cancelled or there is none. */
  async pickPath(kind: 'folder' | 'program'): Promise<string | null> {
    const bot = this.bot
    if (!bot) return null
    const r = await this.run('pick', () => this.bridge.request('relay.pickConnectorPath', { botId: bot.id, kind }, SLOW)) as
      { path: string | null; supported: boolean } | null
    if (!r || this.bot?.id !== bot.id) return null
    if (!r.supported) {
      this.adding({ typed: true })
      this.toast('info', 'This computer has no file dialog Orca can open. Type the path instead.')
    }
    return r.path
  }

  setEnabled(c: Connector, enabled: boolean): Promise<boolean> {
    return this.save(`enable:${c.id}`, { id: c.id, enabled }, `${titleOf(c)} turned ${enabled ? 'on' : 'off'}.`)
  }

  remove(c: Connector): Promise<boolean> {
    const bot = this.bot
    if (!bot) return Promise.resolve(false)
    return this.act(
      `remove:${c.id}`,
      () => this.bridge.request('relay.removeConnector', { botId: bot.id, id: c.id }, EDIT),
      `${titleOf(c)} removed.`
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

  adding(patch: Partial<Adding>): void {
    this.set({ adding: { ...this.state.adding, ...patch } })
  }

  /** Drops the review (and stops an install or check it started). */
  stopAdding(): void {
    void this.cancelJob()
    this.set({ adding: ADDING })
  }

  async chooseConnector(kind: 'folder' | 'program'): Promise<void> {
    const path = await this.pickPath(kind)
    if (path) await this.review(path)
  }

  /** Reads what a folder or program would run. Nothing runs. */
  async review(path: string, args = '', again: string | null = null): Promise<boolean> {
    const bot = this.bot
    if (!bot || !path.trim()) return false
    const input = { botId: bot.id, path: path.trim(), args: splitCommand(args) }
    const r = await this.run('review', () => this.bridge.request('relay.reviewConnector', input, EDIT)) as ReviewAnswer | null
    if (!r || this.bot?.id !== bot.id) return false
    const { typed } = this.state.adding
    const base = { ...ADDING, typed, path, args, again }
    if ('problem' in r) {
      this.set({ adding: { ...base, problem: r.problem } })
      return false
    }
    this.set({ adding: { ...base, review: r.review, id: r.suggest.id, channel: r.suggest.channel, returning: r.returning } })
    return true
  }

  /** Looks again at a connector that changed since it was approved. */
  reviewAgain(c: Connector): Promise<boolean> {
    const [program = '', ...args] = c.custom?.command ?? []
    const folder = c.custom?.folder
    return folder ? this.review(folder, '', c.id) : this.review(program, commandText(args), c.id)
  }

  /** Installs the dependencies or checks the connector, until it ends; true when it worked. */
  async runJob(kind: Job['kind']): Promise<boolean> {
    const bot = this.bot
    const { review } = this.state.adding
    if (!bot || !review || !this.state.adding.trusted || this.state.adding.job?.state === 'running') return false
    // The owner may close the review, or select another bot, while it runs.
    const current = () => this.bot?.id === bot.id && this.state.adding.review?.digest === review.digest
    this.adding({ problem: null })
    let job: Job | null = null
    try {
      job = (await this.bridge.request('relay.startConnectorJob', { botId: bot.id, kind, review: review.digest }, EDIT)) as Job
      while (current()) {
        this.adding({ job })
        if (job.state !== 'running') break
        await this.wait(600)
        job = (await this.bridge.request('relay.connectorJob', { botId: bot.id, id: job.id }, EDIT)) as Job
      }
      if (!current()) {
        if (job.state === 'running') await this.bridge.request('relay.cancelConnectorJob', { botId: bot.id, id: job.id }, EDIT)
        return false
      }
    } catch (err) {
      if (current()) this.adding({ job: null, problem: { code: 'failed', message: message(err) } })
      return false
    }
    if (job.state === 'done' && kind === 'install' && review.install) {
      this.adding({ review: { ...review, install: { ...review.install, done: true } } })
    }
    this.adding({ problem: job.state === 'failed' ? job.problem ?? { code: 'failed', message: 'It did not finish.' } : null })
    return job.state === 'done'
  }

  async cancelJob(): Promise<void> {
    const bot = this.bot
    const { job } = this.state.adding
    if (!bot || job?.state !== 'running') return
    await this.bridge.request('relay.cancelConnectorJob', { botId: bot.id, id: job.id }, EDIT).catch(() => undefined)
  }

  /** Checks the reviewed connector, then connects it. `anyway`: although some checks failed. */
  async connect(anyway = false): Promise<boolean> {
    const v = this.state.view
    const a = this.state.adding
    if (v?.focus !== 'bot' || !v.link || !v.relay || !a.review || !a.trusted) return false
    const channel = a.channel.trim()
    if (!a.again && checkChannel(channel, v.relay.connectors)) return false
    if (!anyway && !(await this.runJob('check'))) return false
    if (this.bot?.id !== v.bot.id || this.state.adding.review?.digest !== a.review.digest) return false
    const name = a.review.manifest?.name ?? a.id
    const ok = await this.save(
      'connect',
      a.again
        ? { id: a.again, review: a.review.digest }
        : { id: a.id, review: a.review.digest, channel, allowed: [], enabled: true, autoLeave: true },
      a.again ? `${name} approved.` : `${name} added.`
    )
    if (ok) this.set({ adding: ADDING })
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
      return this.save(`allow:${r.id}`, { id: c.id, addAllowed: [r.id] }, `${r.name ?? r.id} may talk to the bot now.`)
    }
    return this.save(
      `allow:${r.id}`,
      { id: c.id, addGroups: [r.id], ...(groupsSupported(c) && c.groups.mode === 'off' ? { groups: 'mentions' as const } : {}) },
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
    this.set({ confirmRemove: true, removeError: null, keepWebhook: false, removeHookId: this.boundHook() })
  }

  /** The relay's webhook as the confirmation names it; undefined when the relay cannot say (it is
   *  stopped, or its webhook is not Orca's): the worker then looks it up. */
  private boundHook(): string | null | undefined {
    const v = this.state.view
    const webhook = v?.focus === 'bot' && v.link ? v.relay?.webhook : undefined
    return webhook?.configured ? webhook.orcaHookId ?? undefined : webhook ? null : undefined
  }

  async removeRelay(): Promise<boolean> {
    const bot = this.bot
    if (!bot) return false
    const { keepWebhook, removeHookId } = this.state
    this.set({ removeError: null })
    let removed = false
    let notice: string | undefined
    await this.act(
      'removeRelay',
      async () => {
        const next = await this.bridge.request('relay.removeRelay', { botId: bot.id, keepWebhook, expectedHookId: removeHookId }, SLOW) as View & { notice?: string }
        removed = true
        notice = next.notice
        return next
      },
      `The relay was removed from ${bot.name}.`
    )
    if (this.bot?.id !== bot.id) return removed
    if (removed) {
      this.set({ confirmRemove: false, tab: 'home' })
      if (notice) this.set({ toast: { tone: 'info', text: `The relay was removed from ${bot.name}. ${notice}`, at: Date.now(), stays: true } })
      return true
    }
    // The confirmation stays open with the reason, over what the relay looks like now: some steps
    // may be done, and the next press goes on from there.
    this.set({ removeError: this.state.toast?.text ?? null, toast: null })
    await this.refresh()
    const v = this.state.view
    if (v?.focus !== 'bot' || v.bot.id !== bot.id) return false
    // Gone after all, such as when only the answer took too long.
    this.set(v.link?.mode ? { removeHookId: this.boundHook() } : { confirmRemove: false })
    return false
  }

  /** A relay whose bot Orca does not have: no bot has to be selected. */
  get leftToRemove(): LeftRelay | undefined {
    return this.state.view?.left?.find((l) => l.botId === this.state.confirmLeft)
  }

  askRemoveLeft(botId: string): void {
    this.set({ confirmLeft: botId, removeError: null })
  }

  async removeLeft(): Promise<boolean> {
    const relay = this.leftToRemove
    if (!relay) return false
    this.set({ removeError: null })
    let notice: string | undefined
    let removed = false
    await this.act('removeLeft', async () => {
      const next = await this.bridge.request('relay.removeLeft', { botId: relay.botId }, SLOW) as View & { notice?: string }
      removed = true
      notice = next.notice
      return next
    }, `The relay of ${relay.bot} was removed.`)
    if (removed) {
      this.set({ confirmLeft: null, ...(notice ? { toast: { tone: 'info', text: `The relay of ${relay.bot} was removed. ${notice}`, at: Date.now(), stays: true } } : {}) })
      return true
    }
    this.set({ removeError: this.state.toast?.text ?? null, toast: null })
    await this.refresh()
    if (!this.leftToRemove) this.set({ confirmLeft: null, toast: this.state.removeError ? { tone: 'danger', text: this.state.removeError, at: Date.now() } : null })
    return false
  }

  async deleteWebhook(): Promise<boolean> {
    const bot = this.bot
    const hookId = this.state.confirmWebhookId
    if (!bot || !hookId) return false
    let answer = { deleted: true } as { deleted: boolean; notice?: string }
    const ok = await this.act('deleteWebhook', async () => {
      const next = await this.bridge.request('relay.deleteWebhook', { botId: bot.id, hookId }, SLOW) as View & typeof answer
      answer = next
      return next
    }, 'Webhook automation deleted.')
    if (ok && !answer.deleted) {
      const text = answer.notice ? `The saved webhook URL was cleared. ${answer.notice}` : 'The webhook was already gone in Orca. The saved URL was cleared.'
      this.set({ toast: { tone: 'info', text, at: Date.now(), ...(answer.notice ? { stays: true } : {}) } })
    }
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
