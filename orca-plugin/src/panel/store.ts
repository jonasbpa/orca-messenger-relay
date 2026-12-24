// The panel's state and everything it asks the worker. No DOM here: the view reads `state`
// and calls the actions; tests drive the same actions against a stand-in bridge.
import type { Bot, BotPart, BotRow, ConnectorEdit, ConnectorSetting, Job, LeftRelay, LocalRelayBuild, MoveRow, NewInvite, Pairing, Preset, Problem, RelayMode, RelayRow, RemovalWebhook, RequestItem, Review, ReviewAnswer, RouteEdit, SettingsEdit, TokenCheck, TranscriptionEdit, View, WebhookInfo } from '../protocol'
import {
  changes,
  checkChannel,
  checkGroup,
  checkPerson,
  connectionsOf,
  emptyDraft,
  groupsSupported,
  hasChanges,
  keyOf,
  nameOf,
  newId,
  secretProblem,
  settingValue,
  shownRoutes,
  splitCommand,
  commandText,
  takeSecret,
  titleOf,
  webhookUrl,
  without,
  type Connection,
  type Draft,
  type Kind,
  type TabId
} from './logic'
import { webhookPrompt } from '../inbox'
import { plain } from '../plain'
import { botView, partOf, relayOfBot, seenOf, SHARED, shownAs, type Linked, type Unlinked } from '../shown'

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
export type SavePart = 'people' | 'groups' | 'settings' | 'bots'

/** Adding a connector of the owner's own, or looking at a changed one again. */
export type Adding = {
  /** The relay it goes to. */
  relay: string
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
  relay: '', path: '', args: '', typed: false, again: null, review: null, id: '', channel: '', returning: false, trusted: false, job: null, problem: null
}

export type State = {
  view: View | null
  tab: TabId
  /** The bot shown on the Bots tab, when it is not the one selected in Orca. */
  botId: string | null
  /** The connection opened on the Connections tab, by `keyOf`. */
  open: string | null
  /** Adding a connection: which kind, or `choose`. */
  add: Kind | 'choose' | null
  /** Who answers on the connection being added, when it is not the bot shown (`''`: nobody). */
  addBot: string | null
  /** Connections set to several bots before any group has another one, by `keyOf`. */
  several: Record<string, boolean>
  /** Back to one bot: which connection, whose, and the groups that change hands. */
  confirmOne: { key: string; bot: string; groups: { id: string; from: string }[] } | null
  /** The relay opened on the Relay tab. */
  relayKey: string | null
  relayUpgrade: { version: string; running: string } | null
  /** The relay the update or the local build being confirmed is for. */
  upgradeFor: RelayRow | null
  localBuildPath: string
  localBuild: LocalRelayBuild | null
  trustLocalBuild: boolean
  /** The action running now (its button shows a spinner; the others wait). */
  busy: string | null
  toast: Toast | null
  /** Changes the relay has not answered yet, and what is being typed, by `keyOf`. */
  drafts: Record<string, Draft>
  /** Adding Telegram: the pasted token and what Telegram said about it. */
  tgToken: string
  tgCheck: { status: 'idle' | 'checking' | 'ok' | 'bad'; text: string; for?: string }
  /** Replacing a saved Telegram token, by `keyOf`. */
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
  /** Invites made in this panel run, by `keyOf` (the code is shown only here). */
  invites: Record<string, NewInvite>
  /** The relay whose removal is being confirmed, as it was when that was asked. Each confirmation keeps
   *  what it is about: what the panel shows can become something else while it is open. */
  confirmRemove: RelayRow | null
  /** The relay without a bot whose removal is being confirmed. */
  confirmLeft: { botId: string; shared: boolean } | null
  /** The step the last attempt failed at and what is left, shown in the confirmation. */
  removeError: string | null
  /** The confirmation to delete the downloaded programs is open. */
  confirmProgram: boolean
  /** The move into the shared relay being confirmed; `notes` null: still being checked. */
  confirmMove: { config: string; botId: string; bot: string; own: boolean; notes: string[] | null; creates?: RelayMode; error?: string } | null
  /** The move whose undo is being confirmed, by its settings file. */
  confirmUndo: string | null
  /** The unreadable notes of moves that the confirmation shows. */
  confirmAside: string[] | null
  keepWebhook: boolean
  removeHookId?: string | null
  /** Every webhook a removal of the shared relay names; undefined: it cannot name them all. */
  removeHookIds?: string[]
  /** What the removal being confirmed does with each webhook; null: not known (yet). */
  removeWebhooks: RemovalWebhook[] | null
  /** They are being looked up in Orca. */
  lookingUp: boolean
  /** Webhooks the owner chose to delete though the relay's saved address names none, by ID. */
  alsoDelete: Record<string, boolean>
  /** The bot whose removal from the shared relay is being confirmed. */
  confirmBot: string | null
  /** Stopping a relay that serves several bots is being confirmed. */
  confirmStop: RelayRow | null
  confirmWebhook: { bot: Bot; hookId: string } | null
  /** Replace was pressed on the saved signing secret: its field asks for the new one. */
  replaceSecret: boolean
  /** The saved webhook URL is being replaced: its field shows again. */
  replaceUrl: boolean
  /** The bot's webhooks in Orca, asked when the Bots tab opens. */
  hooks: { status: 'idle' | 'loading' | 'ready'; info: WebhookInfo | null }
  adding: Adding
  /** The mark next to what saves by itself, by `<keyOf>:<part>`. */
  saves: Record<string, SaveState>
  now: number
}

export const SLOW = { timeoutMs: 120000 }
const EDIT = { timeoutMs: 60000 }

export function initial(): State {
  return {
    view: null,
    tab: 'connections',
    botId: null,
    open: null,
    add: null,
    addBot: null,
    several: {},
    confirmOne: null,
    relayKey: null,
    relayUpgrade: null,
    upgradeFor: null,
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
    confirmRemove: null,
    confirmLeft: null,
    removeError: null,
    confirmProgram: false,
    confirmMove: null,
    confirmUndo: null,
    confirmAside: null,
    keepWebhook: false,
    removeWebhooks: null,
    lookingUp: false,
    alsoDelete: {},
    confirmBot: null,
    confirmStop: null,
    confirmWebhook: null,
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

/** What belongs to the bot shown: another bot starts clean, so nothing pasted for one lands at another. */
const ofOneBot = () => {
  const { urlPaste, urlNote, secretPaste, secretNote, pendingWebhookUrl, asked, confirmWebhook, replaceSecret, replaceUrl, hooks } = initial()
  return { urlPaste, urlNote, secretPaste, secretNote, pendingWebhookUrl, asked, confirmWebhook, replaceSecret, replaceUrl, hooks }
}

export class Store {
  state: State = initial()
  private listeners = new Set<() => void>()
  private request = 0
  /** The changes on their way, by `keyOf`. */
  private saving = new Map<string, Draft>()
  private settled = new Map<string, Promise<unknown>>()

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

  /** The bot the Bots tab shows: the one picked there, else the one selected in Orca, else the only one. */
  get bot(): BotRow | null {
    const { view, botId } = this.state
    const bots = view?.bots ?? []
    return bots.find((b) => b.id === (botId ?? view?.selected)) ?? (bots.length === 1 ? bots[0] : null)
  }

  /** That bot with its relay. */
  get shown(): Linked | Unlinked | null {
    return this.state.view && botView(this.state.view, this.bot?.id ?? null)
  }

  pickBot(id: string): void {
    if (id !== this.bot?.id) this.set({ botId: id, ...ofOneBot() })
  }

  /** The relay the Relay tab shows: the one opened there, else the only one. Only for showing it:
   *  what is done names its relay, because this can become another one meanwhile. */
  get relay(): RelayRow | null {
    const rows = this.state.view?.relays ?? []
    return rows.find((r) => r.key === this.state.relayKey) ?? (rows.length === 1 ? rows[0] : null)
  }

  /** The relays with a page of their own: one whose bot Orca does not have can only be removed. */
  get relays(): RelayRow[] {
    const { relays = [], left = [] } = this.state.view ?? {}
    return relays.filter((r) => !left.some((l) => l.botId === r.key))
  }

  /** The relay for several bots of this computer, when there is one. */
  get shared(): RelayRow | undefined {
    return this.state.view?.relays.find((r) => r.shared)
  }

  /** What to call a relay. */
  relayName(row: RelayRow, first = false): string {
    if (row.shared) return first ? 'The shared relay' : 'the shared relay'
    return `${nameOf(this.state.view?.bots ?? [], row.key)}’s relay`
  }

  /** Connections whose settings have a mistake that switches them off: the relay lists only that. */
  get offConnections(): { row: RelayRow; id: string }[] {
    return this.relays.flatMap((row) => (row.relay?.problems ?? []).filter((p) => p.off && p.section === 'connection').map(({ id }) => ({ row, id })))
  }

  row(key: string): RelayRow | undefined {
    return this.state.view?.relays.find((r) => r.key === key)
  }

  get connections(): Connection[] {
    return connectionsOf(this.state.view)
  }

  /** The connection with this key, or with this ID in whichever relay has it. */
  connector(key: string): Connection | undefined {
    return this.connections.find((c) => keyOf(c) === key) ?? this.connections.find((c) => c.id === key)
  }

  /** Where a new connection goes: the relay of the bot that is to answer. */
  get target(): { relay: RelayRow; bot: string } | null {
    const rows = this.state.view?.relays ?? []
    const bot = this.state.addBot ?? this.bot?.id ?? ''
    const relay = bot ? relayOfBot(rows, bot) : rows.find((r) => r.shared)
    return relay ? { relay, bot } : null
  }

  /** Shows a worker answer unless a newer request started meanwhile. */
  private show(next: View, mine: number): void {
    if (mine !== this.request) return
    // Drafts of connections that are gone, or with nothing left to save or typed, drop. One being
    // saved stays: this view may be from before the save, when an undo looks like no change.
    const drafts: Record<string, Draft> = {}
    const now = connectionsOf(next)
    for (const [key, d] of Object.entries(this.state.drafts)) {
      const c = now.find((x) => keyOf(x) === key)
      if (this.saving.has(key)) drafts[key] = d
      else if (c && (Object.keys(changes(c, d)).length > 0 || d.personInput || d.groupInput)) drafts[key] = d
    }
    // Selecting a bot in Orca shows that one, and what was typed for the other goes.
    const other = this.state.view !== null && this.state.view.selected !== next.selected
    const closed = this.outdated(next)
    this.set({ view: next, drafts, ...(other ? { botId: null, addBot: null, ...ofOneBot() } : {}), ...closed })
    if (Object.keys(closed).length && !this.state.busy) {
      this.toast('info', 'What you were about to confirm is not there any more, so nothing was changed.')
    }
  }

  /** The confirmations whose relay, bot or connection this view does not have any more. */
  private outdated(next: View): Partial<State> {
    const { confirmRemove, confirmStop, upgradeFor, relayUpgrade, localBuild, confirmBot, confirmLeft, confirmMove, confirmUndo, confirmAside, confirmOne, confirmWebhook } = this.state
    const row = (r: RelayRow) => next.relays.find((x) => x.key === r.key)
    const move = (config: string, botId?: string) => next.moves?.find((m) => m.config === config && (!botId || m.botId === botId))
    return {
      ...(confirmRemove && !row(confirmRemove)?.link.mode ? { confirmRemove: null } : {}),
      ...(confirmStop && !row(confirmStop) ? { confirmStop: null } : {}),
      ...(upgradeFor && (relayUpgrade || localBuild) && !row(upgradeFor) ? { upgradeFor: null, relayUpgrade: null, localBuild: null, trustLocalBuild: false } : {}),
      ...(confirmBot && !next.relays.find((r) => r.shared)?.bots.includes(confirmBot) ? { confirmBot: null } : {}),
      ...(confirmLeft && !next.left?.some((l) => l.botId === confirmLeft.botId && !!l.shared === confirmLeft.shared) ? { confirmLeft: null } : {}),
      ...(confirmMove && !move(confirmMove.config, confirmMove.botId) && !next.relays.some((r) => r.key === confirmMove.botId && r.configFile === confirmMove.config) ? { confirmMove: null } : {}),
      ...(confirmUndo && move(confirmUndo)?.state !== 'moved' ? { confirmUndo: null } : {}),
      ...(confirmAside && confirmAside.join() !== next.unreadableMoves?.join() ? { confirmAside: null } : {}),
      ...(confirmWebhook && !next.bots.some((b) => b.id === confirmWebhook.bot.id) ? { confirmWebhook: null } : {}),
      ...(confirmOne && !this.sameOwners(confirmOne, connectionsOf(next).find((c) => keyOf(c) === confirmOne.key)) ? { confirmOne: null } : {})
    }
  }

  /** Whether the groups that are to change hands still belong to whom the confirmation said. */
  private sameOwners(asked: NonNullable<State['confirmOne']>, c: Connection | null | undefined): boolean {
    if (!c) return false
    const routes = shownRoutes(c, this.draft(c))
    return asked.groups.every((g) => routes.some((r) => r.id === g.id && r.bot === g.from))
  }

  /** Why nothing can be removed now: a move that has not finished. The worker checks it too. */
  get removalWaits(): string | null {
    if (this.state.view?.unreadableMoves) return 'The notes of a move cannot be read. Until they are set aside on the Relay tab, nothing can be removed.'
    const half = this.state.view?.moves?.find((m) => m.state === 'moving' || m.state === 'undoing')
    return half ? `The move of ${half.bot}’s relay has not finished. Until it has, nothing can be removed.` : null
  }

  async refresh(): Promise<void> {
    const mine = ++this.request
    try {
      this.show((await this.bridge.request('relay.view')) as View, mine)
    } catch (err) {
      if (mine === this.request) this.set({ view: { ...(this.state.view ?? { bots: [], relays: [], setup: null as never }), selected: null, reason: message(err) } })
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
  async act(key: string, work: () => Promise<unknown>, done: string, relay?: string): Promise<boolean> {
    if (this.state.busy) return false
    this.set({ busy: key, toast: null })
    const mine = ++this.request
    try {
      const next = (await work()) as View
      this.show(next, mine)
      const failed = relay !== undefined && !!next.relays.find((r) => r.key === relay)?.error
      if (!failed && done) this.toast('success', done)
      return !failed
    } catch (err) {
      this.toast('danger', message(err))
      return false
    } finally {
      this.set({ busy: null })
    }
  }

  /** Pressing the tab one is on goes back to its list. */
  setTab(tab: TabId): void {
    this.set({ tab, ...(tab === this.state.tab ? { open: null, add: null, relayKey: null } : {}) })
  }

  openConnection(c: Pick<Connection, 'relay' | 'id'>): void {
    this.set({ tab: 'connections', open: keyOf(c), add: null })
  }

  openBot(id: string): void {
    this.pickBot(id)
    this.set({ tab: 'bots' })
  }

  openRelay(key: string | null): void {
    this.set({ tab: 'relay', relayKey: key, relayUpgrade: null, localBuild: null, localBuildPath: '', trustLocalBuild: false })
  }

  /** Turns on a bot or a connection that waits after repeated crashes. */
  turnOn(relay: string, kind: 'bots' | 'connectors', id: string): Promise<boolean> {
    return this.act(`turnOn:${id}`, () => this.bridge.request('relay.turnOn', { relay, kind, id }, EDIT), 'Turned on.', relay)
  }

  // --- Setting a relay up -------------------------------------------------------------------

  /** `relay`: the one whose own program is gone; without it, the program for this computer. */
  install(update: boolean, relay?: string): Promise<boolean> {
    return this.act(
      'install',
      () => this.bridge.request('relay.install', { relay }, SLOW),
      update ? 'orca-relay updated.' : 'orca-relay installed.'
    )
  }

  removeProgram(): Promise<boolean> {
    this.set({ confirmProgram: false })
    return this.act('removeProgram', () => this.bridge.request('relay.removeProgram', {}, SLOW), 'orca-relay removed from this computer.')
  }

  async checkRelayUpgrade(relay: RelayRow): Promise<void> {
    if (!relay || this.state.busy) return
    this.set({ busy: 'checkUpgrade', toast: null })
    try {
      const offer = await this.bridge.request('relay.checkUpgrade', { relay: relay.key }) as State['relayUpgrade']
      if (this.relay?.key !== relay.key) return
      if (offer) this.set({ relayUpgrade: offer, upgradeFor: relay })
      else this.toast('info', 'No compatible verified release is published for this computer yet.')
    } catch (err) {
      if (this.relay?.key === relay.key) this.toast('danger', message(err))
    } finally {
      this.set({ busy: null })
    }
  }

  async upgradeRelay(): Promise<void> {
    const { upgradeFor: relay, relayUpgrade: offer } = this.state
    if (!relay || !offer || this.state.busy) return
    this.set({ relayUpgrade: null, upgradeFor: null })
    await this.act('upgrade', () => this.bridge.request('relay.upgrade', { relay: relay.key, ...offer }, SLOW),
      `The relay is running on v${offer.version}.`)
    this.stillUpdating(relay.key)
  }

  get canSelectLocalBuild(): boolean {
    return this.bridge.localExecutableSelection === true
  }

  async reviewLocalBuild(relay: RelayRow): Promise<void> {
    if (!relay || this.state.busy || !this.canSelectLocalBuild || !this.state.localBuildPath.trim()) return
    this.set({ busy: 'reviewLocalBuild', toast: null, trustLocalBuild: false })
    try {
      const offer = await this.bridge.request('relay.reviewLocalBuild', { relay: relay.key, path: this.state.localBuildPath }) as LocalRelayBuild
      if (this.relay?.key === relay.key) this.set({ localBuild: offer, upgradeFor: relay })
    } catch (err) {
      if (this.relay?.key === relay.key) this.toast('danger', message(err))
    } finally {
      this.set({ busy: null })
    }
  }

  /** The system's file dialog for the build, then the same review (path and SHA-256). */
  async chooseLocalBuild(relay: RelayRow): Promise<void> {
    if (!relay || this.state.busy || !this.canSelectLocalBuild) return
    this.set({ busy: 'chooseLocalBuild', toast: null })
    let picked: { path: string | null; supported: boolean } | null = null
    try {
      picked = await this.bridge.request('relay.pickLocalBuild', { relay: relay.key }, SLOW) as { path: string | null; supported: boolean }
    } catch (err) {
      if (this.relay?.key === relay.key) this.toast('danger', message(err))
    } finally {
      this.set({ busy: null })
    }
    if (!picked || this.relay?.key !== relay.key) return
    if (!picked.supported) {
      this.toast('info', 'This computer has no file dialog Orca can open. Paste the path instead.')
      return
    }
    if (!picked.path) return
    this.set({ localBuildPath: picked.path })
    await this.reviewLocalBuild(relay)
  }

  async useLocalBuild(): Promise<void> {
    const { upgradeFor: relay, localBuild: offer } = this.state
    if (!relay || !offer || !this.state.trustLocalBuild || this.state.busy || !this.canSelectLocalBuild) return
    this.set({ localBuild: null, trustLocalBuild: false, upgradeFor: null })
    await this.act('upgrade', () => this.bridge.request('relay.useLocalBuild', {
      relay: relay.key, reviewId: offer.reviewId, trusted: true
    }, SLOW), `The relay is running on the selected build.`)
    this.stillUpdating(relay.key)
  }

  /** An update that takes longer than Orca lets a request take goes on in the worker. */
  private stillUpdating(key: string): void {
    if (this.row(key)?.link.updating) this.toast('info', 'The update is still being checked. This tab shows how it ends.')
  }

  // --- Moving a relay of one bot into the shared one --------------------------------------------

  moveRow(config: string | null | undefined): MoveRow | undefined {
    return this.state.view?.moves?.find((m) => m.config === config)
  }

  /** Opens the confirmation, and asks meanwhile whether and how it can move. */
  async askMove(config: string, { id: botId, name: bot }: Bot, own: boolean): Promise<void> {
    const asked = { config, botId, bot, own, notes: null }
    this.set({ confirmMove: asked })
    const answer = await this.bridge.request('relay.checkMove', { config }, EDIT).then(
      (a) => a as { notes: string[]; creates?: RelayMode }, (err) => ({ notes: [], error: message(err) }))
    if (this.state.confirmMove === asked) this.set({ confirmMove: { ...asked, ...answer } })
  }

  async move(): Promise<boolean> {
    const asked = this.state.confirmMove
    if (!asked?.notes || asked.error) return false
    this.set({ confirmMove: null })
    const ok = await this.act('move', () => this.bridge.request('relay.move', { config: asked.config, botId: asked.botId }, SLOW), `${asked.bot} is in the shared relay now.`)
    if (!ok) await this.refresh()
    else this.stillMoving(asked.config)
    return ok
  }

  prepareMove(config: string): Promise<boolean> {
    return this.act('prepareMove', () => this.bridge.request('relay.prepareMove', { config }, EDIT), '')
  }

  cancelMove(config: string): Promise<boolean> {
    return this.act('cancelMove', () => this.bridge.request('relay.cancelMove', { config }, EDIT), '')
  }

  /** Takes a move back: a finished one after the confirmation, one that stopped halfway at once. */
  async undoMove(config = this.state.confirmUndo): Promise<boolean> {
    const move = this.moveRow(config)
    this.set({ confirmUndo: null })
    if (!config || !move) return false
    let notice: string | undefined
    const ok = await this.act(`undoMove:${config}`, async () => {
      const next = await this.bridge.request('relay.undoMove', { config, botId: move.botId }, SLOW) as View & { notice?: string }
      notice = next.notice
      return next
    }, `${move.bot} has its own relay again.`)
    if (!ok) await this.refresh()
    else if (!this.stillMoving(config) && notice) this.set({ toast: { tone: 'info', text: notice, at: Date.now(), stays: true } })
    return ok
  }

  /** Puts the notes of moves that nobody can read away, as confirmed. */
  async setAsideMoves(): Promise<boolean> {
    const files = this.state.confirmAside
    if (!files) return false
    this.set({ confirmAside: null })
    let notice: string | undefined
    const ok = await this.act('setAside', async () => {
      const next = await this.bridge.request('relay.setAsideMoves', { files }, SLOW) as View & { notice?: string }
      notice = next.notice
      return next
    }, 'The notes were set aside.')
    if (!ok) await this.refresh()
    else if (notice) this.set({ toast: { tone: 'info', text: notice, at: Date.now(), stays: true } })
    return ok
  }

  closeOldAddress(config: string): Promise<boolean> {
    return this.act(`closeOld:${config}`, () => this.bridge.request('relay.closeOldAddress', { config }, EDIT), 'The old address is closed.')
  }

  /** A move that takes longer than Orca lets a request take goes on in the worker. */
  private stillMoving(config: string): boolean {
    const state = this.moveRow(config)?.state
    if (state !== 'moving' && state !== 'undoing') return false
    this.toast('info', 'The connections are still coming back. This tab shows how it ends.')
    return true
  }

  create(): Promise<boolean> {
    const bot = this.bot
    if (!bot) return Promise.resolve(false)
    return this.act(
      'create',
      () => this.bridge.request('relay.create', { botId: bot.id, mode: this.shared?.link.mode ?? this.state.setupMode }, SLOW),
      this.shared ? `${bot.name} is in the shared relay now.` : 'Relay set up and running.'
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

  unlink(relay: RelayRow): Promise<boolean> {
    return this.act('unlink', () => this.bridge.request('relay.unlink', { relay: relay.key }, SLOW), 'Relay unlinked.')
  }

  start(relay: RelayRow): Promise<boolean> {
    return this.act('start', () => this.bridge.request('relay.start', { relay: relay.key }, SLOW), 'Relay started.')
  }

  /** Stopping a relay silences every bot in it, so with more than one that is said first. */
  askStop(relay: RelayRow): Promise<boolean> {
    if (relay.bots.length < 2) return this.stop(relay)
    this.set({ confirmStop: relay })
    return Promise.resolve(false)
  }

  stop(relay = this.state.confirmStop): Promise<boolean> {
    const seen = this.state.confirmStop ? shownAs(this.state.confirmStop) : undefined
    this.set({ confirmStop: null })
    if (!relay) return Promise.resolve(false)
    return this.act('stop', () => this.bridge.request('relay.stop', { relay: relay.key, seen }, SLOW), 'Relay stopped.')
  }

  setMode(relay: RelayRow, mode: RelayMode): Promise<boolean> {
    return this.act(
      `mode:${mode}`,
      () => this.bridge.request('relay.setMode', { relay: relay.key, mode }, SLOW),
      mode === 'service' ? 'The relay now runs at logon.' : 'The relay now runs inside Orca.'
    )
  }

  /** Removes the logon service a failed switch left behind. */
  removeLeftService(relay: RelayRow): Promise<boolean> {
    return this.act('leftService', () => this.bridge.request('relay.setMode', { relay: relay.key, mode: 'orca' }, SLOW), 'The logon service was removed.')
  }

  /** Registers the logon service of a relay that runs without one. */
  registerService(relay: RelayRow): Promise<boolean> {
    return this.act('registerService', () => this.bridge.request('relay.setMode', { relay: relay.key, mode: 'service' }, SLOW), 'The relay starts at logon now.')
  }

  // --- Channels -----------------------------------------------------------------------------

  /** Adds a connection to a relay. */
  private addTo(relay: string, key: string, edit: Omit<ConnectorEdit, 'relay'>, done: string): Promise<boolean> {
    return this.act(key, () => this.bridge.request('relay.saveConnector', { relay, ...edit }, EDIT), done, relay)
  }

  /** Changes a connection, once what saves by itself there has arrived: it is then as shown. */
  private async save(key: string, c: Connection, edit: Omit<ConnectorEdit, 'relay' | 'id' | 'seen'>, done: string): Promise<boolean> {
    await this.settled.get(keyOf(c))
    return this.act(key, () => this.bridge.request('relay.saveConnector', { ...this.named(c), ...edit }, EDIT), done, c.relay)
  }

  /** The connection in a request: its relay, its ID and what the panel shows of it now. */
  private named(c: Connection): { relay: string; id: string; seen: string } {
    return { relay: c.relay, id: c.id, seen: seenOf(this.connector(keyOf(c)) ?? c) }
  }

  draft(c: Connection): Draft {
    return this.state.drafts[keyOf(c)] ?? emptyDraft()
  }

  /** What is being typed for a connector (nothing is saved). */
  type(c: Connection, patch: Partial<Pick<Draft, 'personInput' | 'personError' | 'groupInput' | 'groupError'>>): void {
    this.set({ drafts: { ...this.state.drafts, [keyOf(c)]: { ...this.draft(c), ...patch } } })
  }

  /** Changes people or groups, and saves at once. */
  private change(c: Connection, part: SavePart, patch: Partial<Draft>): Promise<boolean> {
    const key = keyOf(c)
    this.set({ drafts: { ...this.state.drafts, [key]: { ...this.draft(c), ...patch } } })
    const saved = this.saveDraft(key, part)
    if (!this.settled.has(key)) this.settled.set(key, saved.finally(() => this.settled.delete(key)))
    return saved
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
   * Sends what changed on a connection. One save at a time for each: what changes meanwhile goes in
   * the next one, whatever the panel shows by then.
   */
  private async saveDraft(key: string, part: SavePart): Promise<boolean> {
    this.mark(key, part, 'saving')
    if (this.saving.has(key)) return true
    this.saving.set(key, this.state.drafts[key] ?? emptyDraft())
    const parts = new Set<SavePart>([part])
    let ok = true
    try {
      for (;;) {
        const c = this.connector(key)
        const sent = this.state.drafts[key]
        const edit = c && sent ? changes(c, sent) : {}
        if (!c || !sent || Object.keys(edit).length === 0) break
        this.saving.set(key, sent)
        if (edit.addAllowed || edit.removeAllowed) parts.add('people')
        if (edit.addGroups || edit.removeGroups || edit.groups || edit.groupSenders || edit.routes) parts.add('groups')
        if (edit.bot !== undefined) parts.add('bots')
        const saved = await this.quietly(() => this.bridge.request('relay.saveConnector', { ...this.named(c), ...edit }, EDIT))
        ok &&= saved
        // Saved, or refused: either way the relay's own answer is what shows now.
        const now = this.state.drafts[key]
        if (now) this.set({ drafts: { ...this.state.drafts, [key]: without(now, sent) } })
      }
      const left = this.state.drafts[key]
      if (left) {
        // Without the connection to compare with, a change still waiting could not be sent.
        if (ok && !this.connector(key) && hasChanges(left)) {
          ok = false
          this.toast('danger', 'The last change was not saved: the relay did not show its connections.')
        }
        // What is left says what the relay already has; only typed text stays.
        const { personInput, personError, groupInput, groupError } = left
        this.set({ drafts: { ...this.state.drafts, [key]: { ...emptyDraft(), personInput, personError, groupInput, groupError } } })
      }
    } finally {
      this.saving.delete(key)
    }
    for (const p of parts) this.mark(key, p, ok ? 'saved' : 'error')
    return ok
  }

  /** Runs a save that leaves the rest of the panel usable; an error shows as a message. */
  private async quietly(work: () => Promise<unknown>): Promise<boolean> {
    const mine = ++this.request
    try {
      const next = (await work()) as View
      // Something newer was asked meanwhile, maybe before this was saved: ask again. The answer
      // shows until then, so what comes next is never compared with a view from before the save.
      if (mine === this.request) this.show(next, mine)
      else {
        this.set({ view: next })
        await this.refresh()
      }
      return true
    } catch (err) {
      this.toast('danger', message(err))
      // It may have been refused because the connection changed: show how it is now.
      await this.refresh()
      return false
    }
  }

  /** Allows the typed person (or several, pasted), checked first. */
  addPerson(c: Connection): Promise<boolean> {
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

  removePerson(c: Connection, value: string): Promise<boolean> {
    return this.change(c, 'people', { people: { ...this.draft(c).people, [value]: false } })
  }

  addGroup(c: Connection): Promise<boolean> {
    const d = this.draft(c)
    const r = c.custom?.groupIds ? checkPerson(c.channel, d.groupInput, c.custom.groupIds) : checkGroup(c.channel, d.groupInput)
    if ('error' in r) {
      this.type(c, { groupError: r.error })
      return Promise.resolve(false)
    }
    if (c.routes) {
      this.type(c, { groupInput: '', groupError: null })
      return this.setRoutes(c, [r.value], { bot: d.bot ?? c.bot ?? '' })
    }
    return this.change(c, 'groups', { groups: { ...d.groups, [r.value]: true }, groupInput: '', groupError: null })
  }

  toggleGroup(c: Connection, id: string, on: boolean): Promise<boolean> {
    return this.change(c, 'groups', { groups: { ...this.draft(c).groups, [id]: on } })
  }

  setGroupMode(c: Connection, groupMode: Draft['groupMode']): Promise<boolean> {
    return this.change(c, 'groups', { groupMode })
  }

  setAnyone(c: Connection, anyone: boolean): Promise<boolean> {
    return this.change(c, 'groups', { anyone })
  }

  // --- Who answers (a relay for several bots) -------------------------------------------------

  /** Changes groups of a connection, and saves at once. */
  setRoutes(c: Connection, ids: string[], edit: Omit<RouteEdit, 'id'>, bot?: string): Promise<boolean> {
    const d = this.draft(c)
    const routes = { ...d.routes }
    for (const id of ids) {
      const now = shownRoutes(c, d).find((r) => r.id === id)
      const whole = !now || now.closed
      // A new entry, or one to be written anew, says everything.
      const base = whole ? { bot: now?.bot ?? c.bot ?? '', read: now?.read ?? 'mentions', senders: now?.senders ?? 'allowed' } : {}
      routes[id] = edit.remove ? { remove: true } : { ...base, ...(routes[id]?.remove ? {} : routes[id]), ...edit }
    }
    return this.change(c, bot === undefined ? 'groups' : 'bots', { routes, ...(bot === undefined ? {} : { bot }) })
  }

  /** Another bot for the private chats. With one bot answering, its groups go along. */
  setBot(c: Connection, bot: string, along: boolean): Promise<boolean> {
    const d = this.draft(c)
    const before = d.bot ?? c.bot ?? ''
    const ids = along && before ? shownRoutes(c, d).filter((r) => r.bot === before && !r.closed).map((r) => r.id) : []
    return this.setRoutes(c, ids, { bot }, bot)
  }

  /** One bot for everything: asks first when groups of another bot change hands. */
  oneBot(c: Connection): void {
    const key = keyOf(c)
    const d = this.draft(c)
    const bot = d.bot ?? c.bot ?? ''
    const groups = shownRoutes(c, d).flatMap((r) => (r.bot !== null && r.bot !== bot ? [{ id: r.id, from: r.bot }] : []))
    if (groups.length) this.set({ confirmOne: { key, bot, groups } })
    else this.set({ several: { ...this.state.several, [key]: false } })
  }

  async takeOver(): Promise<boolean> {
    const asked = this.state.confirmOne
    const c = asked && this.connector(asked.key)
    if (!asked || !this.sameOwners(asked, c)) {
      this.set({ confirmOne: null })
      return false
    }
    this.set({ confirmOne: null, several: { ...this.state.several, [asked.key]: false } })
    return this.setRoutes(c!, asked.groups.map((g) => g.id), { bot: asked.bot })
  }

  /** Saves one of a connector's own settings; what is wrong with it, or null once it is saved. */
  async saveSetting(c: Connection, setting: ConnectorSetting, raw: string | boolean): Promise<string | null> {
    const checked = typeof raw === 'boolean' ? { value: raw } : settingValue(setting, raw)
    if ('error' in checked) return checked.error
    this.mark(keyOf(c), 'settings', 'saving')
    const settings = { [setting.key]: checked.value }
    const ok = await this.quietly(() => this.bridge.request('relay.saveConnector', { ...this.named(c), settings }, EDIT))
    this.mark(keyOf(c), 'settings', ok ? 'saved' : 'error')
    return ok ? null : 'Not saved.'
  }

  /** The system's dialog for a folder or a file; null when cancelled or there is none. */
  async pickPath(kind: 'folder' | 'program', relay = this.target?.relay.key): Promise<string | null> {
    if (!relay) return null
    const r = await this.run('pick', () => this.bridge.request('relay.pickConnectorPath', { relay, kind }, SLOW)) as
      { path: string | null; supported: boolean } | null
    if (!r) return null
    if (!r.supported) {
      this.adding({ typed: true })
      this.toast('info', 'This computer has no file dialog Orca can open. Type the path instead.')
    }
    return r.path
  }

  setEnabled(c: Connection, enabled: boolean): Promise<boolean> {
    return this.save(`enable:${c.id}`, c, { enabled }, `${titleOf(c)} turned ${enabled ? 'on' : 'off'}.`)
  }

  async remove(c: Connection): Promise<boolean> {
    await this.settled.get(keyOf(c))
    const ok = await this.act(
      `remove:${c.id}`,
      () => this.bridge.request('relay.removeConnector', this.named(c), EDIT),
      `${titleOf(c)} removed.`,
      c.relay
    )
    if (ok && this.state.open === keyOf(c)) this.set({ open: null })
    return ok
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

  /** Starts adding a connection. */
  startAdding(add: State['add']): void {
    this.stopAdding()
    this.set({ add, open: null, tgToken: '', tgReplace: null, tgCheck: { status: 'idle', text: '' } })
  }

  /** What every new connection has, and whose it is in a relay for several bots. */
  private fresh(target: NonNullable<Store['target']>) {
    return { allowed: [], enabled: true, autoLeave: true, ...(target.relay.shared ? { bot: target.bot } : {}) }
  }

  /** Adds a connection and opens its page. */
  private async addNew(target: NonNullable<Store['target']>, key: string, edit: Omit<ConnectorEdit, 'relay'>, done: string): Promise<boolean> {
    const relay = target.relay.key
    const ok = await this.addTo(relay, key, { ...edit, ...this.fresh(target) }, done)
    if (ok) this.set({ add: null, addBot: null, open: keyOf({ relay, id: edit.id }) })
    return ok
  }

  async addTelegram(): Promise<boolean> {
    const target = this.target
    if (!target?.relay.relay) return false
    const token = this.state.tgToken.trim()
    const id = newId('telegram', target.relay.relay.connectors)
    const ok = await this.addNew(target, 'add:telegram', { id, preset: 'telegram', token }, 'Telegram connected. Now add who may talk to the bot.')
    if (ok) this.set({ tgToken: '', tgCheck: { status: 'idle', text: '' } })
    return ok
  }

  async replaceToken(c: Connection): Promise<boolean> {
    const token = this.state.tgToken.trim()
    const ok = await this.save(`token:${c.id}`, c, { token }, 'Bot token replaced.')
    if (ok) this.set({ tgToken: '', tgReplace: null, tgCheck: { status: 'idle', text: '' } })
    return ok
  }

  async addWhatsApp(): Promise<boolean> {
    const target = this.target
    if (!target?.relay.relay) return false
    const id = newId('whatsapp', target.relay.relay.connectors)
    return this.addNew(target, 'add:whatsapp', { id, preset: this.state.waPreset }, 'WhatsApp added. Scan the QR code to link the phone.')
  }

  async loadPairing(c: Connection): Promise<void> {
    try {
      const p = (await this.bridge.request('relay.pairing', { relay: c.relay, id: c.id })) as Pairing
      this.set({ pairing: { ...this.state.pairing, [keyOf(c)]: p } })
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
  async review(path: string, args = '', again: string | null = null, relay = this.target?.relay.key): Promise<boolean> {
    if (!relay || !path.trim()) return false
    const input = { relay, path: path.trim(), args: splitCommand(args) }
    const r = await this.run('review', () => this.bridge.request('relay.reviewConnector', input, EDIT)) as ReviewAnswer | null
    if (!r) return false
    const { typed } = this.state.adding
    const base = { ...ADDING, relay, typed, path, args, again }
    if ('problem' in r) {
      this.set({ adding: { ...base, problem: r.problem } })
      return false
    }
    this.set({ adding: { ...base, review: r.review, id: r.suggest.id, channel: r.suggest.channel, returning: r.returning } })
    return true
  }

  /** Looks again at a connector that changed since it was approved. */
  reviewAgain(c: Connection): Promise<boolean> {
    const [program = '', ...args] = c.custom?.command ?? []
    const folder = c.custom?.folder
    return folder ? this.review(folder, '', keyOf(c), c.relay) : this.review(program, commandText(args), keyOf(c), c.relay)
  }

  /** Installs the dependencies or checks the connector, until it ends; true when it worked. */
  async runJob(kind: Job['kind']): Promise<boolean> {
    const { review, relay } = this.state.adding
    if (!review || !this.state.adding.trusted || this.state.adding.job?.state === 'running') return false
    // The owner may close the review while it runs.
    const current = () => this.state.adding.review?.digest === review.digest
    this.adding({ problem: null })
    let job: Job | null = null
    try {
      job = (await this.bridge.request('relay.startConnectorJob', { relay, kind, review: review.digest }, EDIT)) as Job
      while (current()) {
        this.adding({ job })
        if (job.state !== 'running') break
        await this.wait(600)
        job = (await this.bridge.request('relay.connectorJob', { relay, id: job.id }, EDIT)) as Job
      }
      if (!current()) {
        if (job.state === 'running') await this.bridge.request('relay.cancelConnectorJob', { relay, id: job.id }, EDIT)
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
    const { job, relay } = this.state.adding
    if (job?.state !== 'running') return
    await this.bridge.request('relay.cancelConnectorJob', { relay, id: job.id }, EDIT).catch(() => undefined)
  }

  /** Checks the reviewed connector, then connects it. `anyway`: although some checks failed. */
  async connect(anyway = false): Promise<boolean> {
    const a = this.state.adding
    const again = a.again ? this.connector(a.again) : undefined
    const target = this.target
    if (!a.review || !a.trusted || (a.again ? !again : target?.relay.key !== a.relay || !target.relay.relay)) return false
    const channel = a.channel.trim()
    if (!a.again && checkChannel(channel, this.sameNames(target!))) return false
    if (!anyway && !(await this.runJob('check'))) return false
    if (this.state.adding.review?.digest !== a.review.digest) return false
    const name = a.review.manifest?.name ?? a.id
    const review = a.review.digest
    const ok = again
      ? await this.save('connect', again, { review }, `${name} approved.`)
      : await this.addNew(target!, 'connect', { id: a.id, review, channel }, `${name} added.`)
    if (ok) this.set({ adding: ADDING })
    return ok
  }

  /** The connections a new channel name must differ from: in a relay for several bots, one name per bot. */
  sameNames({ relay, bot }: NonNullable<Store['target']>): { channel: string }[] {
    if (!relay.shared) return relay.relay?.connectors ?? []
    return Object.values(partOf(relay, bot)?.channels ?? {}).map((channel) => ({ channel }))
  }

  // --- Settings and webhook -----------------------------------------------------------------

  saveSettings(key: string, edit: Omit<SettingsEdit, 'botId'>, done: string, botId = this.bot?.id): Promise<boolean> {
    if (!botId || this.bot?.id !== botId) return Promise.resolve(false)
    return this.act(key, () => this.bridge.request('relay.saveSettings', { botId, ...edit }, SLOW), done, relayOfBot(this.state.view?.relays ?? [], botId)?.key)
  }

  /** The transcription programs and model of a relay. */
  savePrograms(relay: string, transcription: TranscriptionEdit, done: string): Promise<boolean> {
    return this.act('transcription', () => this.bridge.request('relay.savePrograms', { relay, transcription }, SLOW), done, relay)
  }

  /** A panel preference for a bot or a relay (null when unset or unavailable). */
  async pref(name: string, botId: string): Promise<string | null> {
    const value = await this.bridge.prefs?.get(`panel:${name}:${botId}`).catch(() => null)
    return typeof value === 'string' ? value : null
  }

  async setPref(name: string, botId: string, value: string): Promise<void> {
    await this.bridge.prefs?.set(`panel:${name}:${botId}`, value).catch(() => undefined)
  }

  /** Copies a prompt for an agent; true when it is on the clipboard. */
  async copyAgentPrompt(text: string): Promise<boolean> {
    const ok = (await this.bridge.copy?.(text)) ?? false
    this.toast(ok ? 'success' : 'danger', ok ? 'Prompt copied: paste it into a bot’s chat or another agent.' : 'Could not copy the prompt.')
    return ok
  }

  transcriptionRequest(name: string, relay: string, input: Record<string, string> = {}): Promise<unknown> {
    return this.bridge.request(name, { relay, ...input }, SLOW)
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
    const v = this.shown
    const configured = !!v?.link && !!v.relay?.webhook.configured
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
  async makeInvite(c: Connection): Promise<boolean> {
    const invite = (await this.run(`invite:${c.id}`, () =>
      this.bridge.request('relay.invite', { relay: c.relay, id: c.id }, EDIT)
    )) as NewInvite | null
    if (!invite) return false
    this.set({ invites: { ...this.state.invites, [keyOf(c)]: invite } })
    await this.refresh()
    return true
  }

  revokeInvite(c: Connection, invite: string): Promise<boolean> {
    return this.act(`revoke:${invite}`, () => this.bridge.request('relay.revokeInvite', { relay: c.relay, id: c.id, invite }, EDIT), 'Invite revoked.', c.relay)
  }

  /** Lets a request in: a person joins who may talk; a group joins the allowed groups (with
   *  groups turned on, only when mentioned, if they were off). `bot`: who answers in the group. */
  allowRequest(c: Connection, r: RequestItem, bot = c.bot ?? ''): Promise<boolean> {
    if (r.kind === 'person') {
      return this.save(`allow:${r.id}`, c, { addAllowed: [r.id] }, `${r.name ?? r.id} may talk to the bot now.`)
    }
    const group = c.routes
      ? { routes: [{ id: r.id, bot, read: 'mentions' as const, senders: 'allowed' as const }] }
      : { addGroups: [r.id], ...(groupsSupported(c) && c.groups.mode === 'off' ? { groups: 'mentions' as const } : {}) }
    return this.save(`allow:${r.id}`, c, group, `${r.name ?? 'The group'} is allowed now.`)
  }

  markRequest(c: Connection, r: RequestItem, action: 'ignore' | 'unignore' | 'forget'): Promise<boolean> {
    return this.act(
      `mark:${r.id}`,
      () => this.bridge.request('relay.markRequest', { relay: c.relay, id: c.id, kind: r.kind, request: r.id, action }, EDIT),
      action === 'ignore' ? 'Ignored: it stays quiet.' : action === 'unignore' ? 'Back in the requests.' : 'Forgotten.',
      c.relay
    )
  }

  setAutoLeave(c: Connection, on: boolean): Promise<boolean> {
    return this.save(`autoleave:${c.id}`, c, { autoLeave: on }, on ? 'The bot leaves groups you have not allowed.' : 'Auto-leave is off.')
  }

  /** Removes a relay the panel set up (after the owner confirmed). */
  askRemove(relay: RelayRow): void {
    this.set({ confirmRemove: relay, removeError: null, keepWebhook: false, ...this.boundHooks(relay) })
    void this.lookUpWebhooks(relay.key)
  }

  /** Asks which webhooks a removal deletes, so that the confirmation names them. Without an answer
   *  the removal itself still finds out, or says that it could not. */
  async lookUpWebhooks(relay: string, botId?: string): Promise<void> {
    const mine = ++this.lookup
    this.set({ removeWebhooks: null, alsoDelete: {}, lookingUp: true })
    const answer = await this.bridge.request('relay.removalWebhooks', { relay, botId }, EDIT).catch(() => null) as { webhooks: RemovalWebhook[] } | null
    if (mine !== this.lookup) return
    if (!answer) return this.set({ lookingUp: false })
    const { webhooks } = answer
    const known = webhooks.flatMap((w) => (w.state === 'known' ? [w.hookId] : []))
    const several = relay === SHARED && !botId
    this.set({
      lookingUp: false, removeWebhooks: webhooks,
      ...(several ? { removeHookIds: known } : { removeHookId: known[0] ?? (webhooks[0]?.state === 'none' ? null : undefined) })
    })
  }

  private lookup = 0

  /** The webhooks the owner chose by name, as far as the confirmation still offers them. */
  private chosenHooks(): string[] | undefined {
    const ids = (this.state.removeWebhooks ?? []).flatMap((w) => (w.state === 'only' && this.state.alsoDelete[w.hookId] ? [w.hookId] : []))
    return ids.length ? ids : undefined
  }

  /** The relay's webhooks as the confirmation names them. */
  private boundHooks(row: RelayRow): Pick<State, 'removeHookId' | 'removeHookIds'> {
    const bots = row.relay?.bots
    if (!row.shared) return { removeHookId: this.boundHook(bots?.[0]), removeHookIds: undefined }
    // One that cannot say leaves the looking up to the worker.
    const ids = bots?.every((b) => b.webhook) ? bots.flatMap((b) => b.webhook?.orcaHookId ?? []) : undefined
    return { removeHookId: undefined, removeHookIds: ids }
  }

  /** A bot's webhook as a confirmation names it; undefined when the relay cannot say (it is
   *  stopped, or its webhook is not Orca's): the worker then looks it up. */
  private boundHook(part: BotPart | undefined): string | null | undefined {
    const webhook = part?.webhook
    return webhook?.configured ? webhook.orcaHookId ?? undefined : webhook ? null : undefined
  }

  askRemoveBot(id: string): void {
    this.set({ confirmBot: id, removeError: null, keepWebhook: false, removeHookId: this.boundHook(partOf(this.shared, id)) })
    void this.lookUpWebhooks(SHARED, id)
  }

  /** Takes a bot out of the shared relay. The relay and its other bots go on. */
  async removeBot(): Promise<boolean> {
    const { confirmBot: id, keepWebhook, removeHookId } = this.state
    if (!id) return false
    const done = `${nameOf(this.state.view?.bots ?? [], id)} was taken out of the relay.`
    const removed = await this.removal('removeBot', () =>
      this.bridge.request('relay.removeBot', { botId: id, keepWebhook, expectedHookId: removeHookId, alsoDelete: this.chosenHooks() }, SLOW), done)
    if (removed) this.set({ confirmBot: null })
    else {
      await this.refresh()
      if (this.shared?.bots.includes(id)) this.set({ confirmBot: id, removeHookId: this.boundHook(partOf(this.shared, id)) })
      else this.notConfirmed({ confirmBot: null })
    }
    return removed
  }

  /** Closes a confirmation whose relay is gone after a failure, which is then said outside of it. */
  private notConfirmed(patch: Partial<State>): void {
    const { removeError } = this.state
    this.set({ ...patch, toast: removeError ? { tone: 'danger', text: removeError, at: Date.now() } : null })
  }

  /** One removal. What was left in place is said until dismissed; a failure goes to the
   *  confirmation, which stays open. */
  private async removal(key: string, work: () => Promise<unknown>, done: string): Promise<boolean> {
    this.set({ removeError: null })
    let answer: { notice?: string } | null = null
    await this.act(key, async () => (answer = await work() as View & { notice?: string }), done)
    const { notice } = (answer ?? {}) as { notice?: string }
    if (answer && notice) this.set({ toast: { tone: 'info', text: `${done} ${notice}`, at: Date.now(), stays: true } })
    if (!answer) this.set({ removeError: this.state.toast?.text ?? null, toast: null })
    return !!answer
  }

  async removeRelay(): Promise<boolean> {
    const { confirmRemove: row, keepWebhook, removeHookId, removeHookIds } = this.state
    if (!row) return false
    const removed = await this.removal('removeRelay', () =>
      this.bridge.request('relay.removeRelay', { relay: row.key, keepWebhook, expectedHookId: removeHookId, expectedHookIds: removeHookIds, alsoDelete: this.chosenHooks(), seen: shownAs(row) }, SLOW),
    row.shared ? 'The shared relay was removed.' : `The relay was removed from ${nameOf(this.state.view?.bots ?? [], row.key)}.`)
    if (removed) {
      this.set({ confirmRemove: null, relayKey: null })
      return true
    }
    // The confirmation stays open over what the relay looks like now: some steps may be done, and
    // the next press goes on from there. It is gone after all when only the answer took too long.
    await this.refresh()
    const now = this.row(row.key)
    if (now?.link.mode) this.set({ confirmRemove: now, ...this.boundHooks(now) })
    else this.notConfirmed({ confirmRemove: null })
    return false
  }

  /** A relay whose bot Orca does not have: no bot has to be selected. */
  get leftToRemove(): LeftRelay | undefined {
    const { view, confirmLeft: asked } = this.state
    return view?.left?.find((l) => l.botId === asked?.botId && !!l.shared === asked.shared)
  }

  askRemoveLeft({ botId, shared }: LeftRelay): void {
    this.set({ confirmLeft: { botId, shared: !!shared }, removeError: null })
  }

  async removeLeft(): Promise<boolean> {
    const left = this.leftToRemove
    if (!left) return false
    const removed = await this.removal('removeLeft', () => this.bridge.request('relay.removeLeft', { botId: left.botId, shared: !!left.shared }, SLOW),
      left.shared ? `${left.bot} was taken out of the relay.` : `The relay of ${left.bot} was removed.`)
    if (removed) {
      this.set({ confirmLeft: null })
      return true
    }
    await this.refresh()
    if (!this.leftToRemove) this.notConfirmed({ confirmLeft: null })
    return false
  }

  async deleteWebhook(): Promise<boolean> {
    const asked = this.state.confirmWebhook
    if (!asked) return false
    const { bot, hookId } = asked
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
    this.set({ confirmWebhook: null })
    if (this.bot?.id === bot.id) await this.loadWebhooks()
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
