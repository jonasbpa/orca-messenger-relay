// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
import type { ModelFile, ModelId, WhisperHardware } from './transcription-models'
import type { ModelDownload, PathCheck, PathKind } from './transcription'

/** The bot's picture as Orca shows it: one of Orca's mascots (as an image) or an emoji. */
export type BotAvatar = { kind: 'image'; src: string } | { kind: 'emoji'; text: string }
export type Bot = { id: string; name: string; avatar?: BotAvatar }

/** A channel preset the relay can add (see the relay's docs/reference.md). */
export type Preset = 'telegram' | 'whatsmeow' | 'whatsapp-rust'

/** Whether the bot takes part in groups: never, only when mentioned or replied to, or always. */
export type GroupMode = 'off' | 'mentions' | 'all'

/** A group the relay received a message from (allowed or not). */
export type SeenGroup = { id: string; name?: string; lastSeen: number }

/** One relay connector, as `GET /v1/connectors` shows it. Secrets only say whether they are set. */
export type Connector = {
  id: string
  kind: string
  channel: string
  preset: Preset | null
  enabled: boolean
  allowed: string[]
  secrets: Record<string, boolean | undefined>
  envManaged: boolean
  groups: { mode: GroupMode; allowed: string[]; senders: 'allowed' | 'anyone' }
  /** Started connectors: whether the connector can take part in groups. */
  groupsSupported?: boolean
  seenGroups?: SeenGroup[]
  started?: boolean
  state?: string
  detail?: string | null
  pairing?: boolean
  lastInbound?: string | null
  /** The account the connector runs as (`@bot` on Telegram, a WhatsApp number). */
  account?: string | null
  /** The connector tells the relay about strangers (requests, invites). */
  strangersSupported?: boolean
  leaveGroupsSupported?: boolean
  /** Minutes before leaving a group nobody allowed; null: auto-leave is off. */
  autoLeaveMinutes?: number | null
  requests?: RequestItem[]
  invites?: InviteItem[]
  /** Names the relay saw for senders, by ID (Telegram user ID, WhatsApp number). */
  contacts?: Record<string, { name?: string; username?: string }>
  /** Newer relays: the name the owner sees, and the platform the connector says it serves. */
  name?: string | null
  platform?: string | null
  /** Why the connector cannot run, when the relay knows. */
  problem?: Problem | null
  /** A connector of the owner's own, as its manifest describes it. */
  custom?: CustomInfo | null
  /** In a relay for several bots: who has its private chats (null: nobody), and each group. */
  bot?: string | null
  routes?: GroupRoute[]
  /** Waits, after the relay crashed again and again, until the owner turns it on. */
  held?: boolean
}

/** Who answers in a group, and which messages the bot reads there. */
export type GroupRoute = {
  id: string
  bot: string | null
  read: 'mentions' | 'all'
  senders: 'allowed' | 'anyone'
  /** Its entry in relay.toml has a mistake: no bot answers there. */
  closed?: boolean
}

/** A change to one group of a connection. A bot of `''` is nobody. */
export type RouteEdit = { id: string; bot?: string; read?: GroupRoute['read']; senders?: GroupRoute['senders']; remove?: boolean }

/** A part of relay.toml the relay cannot use as written. `off`: all of that part is off. */
export type SectionProblem = { section: 'bot' | 'connection' | 'relay'; id: string; message: string; off: boolean }

/** What a relay says about one of its bots. Without `settings` the bot does not run. */
export type BotPart = {
  id: string
  name: string
  running: boolean
  problem?: string | null
  held?: boolean
  /** The name it knows each of its connections by. */
  channels?: Record<string, string>
  settings?: RelaySettings
  webhook?: RelayInfo['webhook']
  delivery?: RelayInfo['delivery']
  pending?: RelayInfo['pending']
  transcription?: TranscriptionInfo
}

/** What is wrong, in the relay's words; `detail` is the connector's own last line (untrusted). */
export type Problem = { code: string; message: string; detail?: string }

/** How a platform names a person or a group (from a manifest, untrusted text). */
export type IdField = { label: string; hint?: string; placeholder?: string; format?: 'text' | 'digits' }

export type ManifestIcon = { path: string; color?: string; filled?: boolean }

/** A setting a connector declares. A secret only says whether it is `set`. */
export type ConnectorSetting = {
  key: string
  label: string
  type: 'text' | 'secret' | 'number' | 'switch' | 'choice' | 'file' | 'folder'
  hint?: string
  placeholder?: string
  required?: boolean
  default?: string | number | boolean | null
  options?: { value: string; label: string }[]
  value?: string | number | boolean | null
  set?: boolean
}

export type CustomInfo = {
  /** The owner reviewed it (connectors added by hand in relay.toml have no review). */
  approved: boolean
  description: string | null
  version: string | null
  homepage: string | null
  icon: ManifestIcon | null
  loginSteps: string[]
  people: IdField | null
  groupIds: IdField | null
  settings: ConnectorSetting[]
  /** Why the approval no longer holds: it changed, or its folder is gone. */
  problem?: Problem | null
  /** Only for the panel on the relay's own computer. */
  command?: string[]
  folder?: string | null
}

/** What adding a connector would run, exactly, as the relay read it. */
export type Review = {
  digest: string
  /** The files whose change asks for a new review; `entry` is false when none of them is code. */
  watched?: { files: string[]; entry: boolean }
  folder: string | null
  dir: string
  manifest: {
    name: string
    description?: string
    version?: string
    homepage?: string
    icon?: ManifestIcon
    settings?: ConnectorSetting[]
  } | null
  command: string[]
  needs: { name: string; min?: string; url?: string; path?: string | null }[]
  install: { command: string[]; found: boolean; done: boolean } | null
}

export type ReviewAnswer =
  | { review: Review; suggest: { id: string; channel: string }; returning: boolean }
  | { problem: Problem }

/** An install or a quick check the relay runs while a connector is added. */
export type Job = {
  id: string
  kind: 'install' | 'check'
  review: string
  state: 'running' | 'done' | 'failed' | 'cancelled'
  problem?: Problem
  output: string[]
  failed: { name: string; detail?: string | null }[]
  checks: number
}

/** Someone not allowed who wrote to the bot, or a group it is in. `preview` is untrusted. */
export type RequestItem = {
  kind: 'person' | 'group'
  id: string
  name?: string
  username?: string
  preview?: string
  firstSeen: number
  lastSeen: number
  count: number
  ignored: boolean
  left: boolean
}

/** An open invite (never its code). */
export type InviteItem = { id: string; hint: string; created: string; expires: string }

/** A new invite: its code, shown once, and the link that carries it. */
export type NewInvite = { code: string; link: string | null; qr?: { size: number; path: string }; expires: string }

export type RelayInfo = {
  version: string
  botName: string
  editable: boolean
  readOnly: string | null
  connectors: Connector[]
  /** Relay-wide behavior; `envManaged` names the RELAY_* variables that decide instead. */
  settings: RelaySettings
  webhook: { configured: boolean; orcaHookId?: string | null; lastAttempt: string | null; lastDelivered: boolean | null; credentialsRejected?: boolean }
  /** How messages reach the bot: its webhook, or (no webhook yet) the outbox, where they wait
   *  for one; older relays leave it out. */
  delivery?: { mode: 'webhook' | 'outbox' | 'none'; outbox: number }
  pending: { buffered: number }
  transcription?: TranscriptionInfo
  /** Newer relays: an official release program, or a local build (`executable` only for the relay's own session). */
  build?: RelayBuild
  /** A relay for several bots: they are here, and nothing of one bot is at the top. */
  bots?: BotPart[]
  problems?: SectionProblem[]
  /** Relays of one bot that moved into it (newer relays; only for the relay's own session). */
  moves?: RelayMove[]
}

/** A move as the relay for several keeps it. `config`: the settings file of the old relay. */
export type RelayMove = {
  id: string
  bot: string
  config: string
  connections: string[]
  unfinished: boolean
  /** The port of the old relay, while it is still answered there. */
  oldPort: number | null
  undoBlocked: string | null
}

/**
 * A relay of one bot on its way into the shared one, or moved there. `waiting`: one the panel did
 * not set up, which its owner has to stop first (`ready`: it is gone and its port is free).
 */
export type MoveRow = {
  config: string
  botId: string
  bot: string
  state: 'waiting' | 'moving' | 'moved' | 'undoing'
  ready?: boolean
  port: number
  /** The panel set it up, so an undo starts it again. */
  own: boolean
  /** What went wrong at the last try. */
  error?: string
  /** The old address is still answered, for open chats and scripts. */
  oldAddress?: boolean
  /** Why it cannot be undone now. */
  undoBlocked?: string
}

/** A relay as the panel shows it, for one bot or several. */
export type RelayShown = Pick<RelayInfo, 'version' | 'editable' | 'readOnly' | 'connectors' | 'build'> & {
  bots: BotPart[]
  problems: SectionProblem[]
  moves?: RelayMove[]
}

export type RelayBuild = { official: boolean; release: string | null; executable?: string | null }

export type TranscriptionInfo = {
  enabled: boolean | null
  ready: boolean
  ffmpegFound: boolean
  whisperFound: boolean
  modelFound: boolean
  language: string
  cpuThreads: number | null
  usableMemoryBytes?: number | null
  ffmpeg?: string | null
  whisper?: string | null
  model?: string | null
  /** Local session only (newer relays): the configured paths and why transcription cannot run. */
  ffmpegConfigured?: string | null
  whisperConfigured?: string | null
  problem?: string | null
  notes?: string[]
}

export type TranscriptionEdit = { enabled?: boolean; ffmpeg?: string; whisper?: string; model?: string; language?: string }
export type TranscriptionHost = {
  hardware: WhisperHardware
  files: ModelFile[]
  directory: string
  /** For the agent prompt: the relay program of this bot, whether it has `orca-relay transcription`, and the OS. */
  agent?: { program: string | null; cli: boolean; platform: string; configFile: string | null }
}
export type LocalRelayBuild = { path: string; sha256: string; reviewId: string }

/** How a relay the plugin set up runs: as a logon service, or inside Orca (started by the plugin). */
export type RelayMode = 'service' | 'orca'

/** The relay of the selected bot. */
export type LinkInfo = {
  url: string
  /** `local`: found on this machine (no token typed); `remote`: linked by URL and admin token. */
  kind: 'local' | 'remote'
  /** Set up by the plugin: how it runs (it can switch); `null` for a relay run some other way. */
  mode: RelayMode | null
  running: boolean
  /** A relay the panel set up, not running: stopped by the owner (else it failed to start). */
  stopped?: boolean
  /** The worker owns this running process and can restart it by itself. */
  canUpgrade?: boolean
  upgradeNeeded?: boolean
  /** The orca-relay program this relay runs is not on this computer any more. */
  programMissing?: boolean
  /** Run inside Orca, with a logon service a failed switch may have left registered. */
  serviceLeft?: boolean
  /** Runs now, but its logon service is not registered, or with a program that is gone. */
  serviceMissing?: boolean
  /** The shared relay: an update is being made and checked. */
  updating?: boolean
  /** The shared relay: how its last update failed. */
  updateError?: string
  /** On its way into the shared relay, or back. */
  moving?: boolean
  /** How the last move of this relay failed. */
  moveError?: string
}

/** What the panel needs to set a relay up for a bot. */
export type Setup = {
  /** The orca-relay program the plugin found, or null. */
  binary: string | null
  /** Its version; null when it is too old for the plugin (then it offers to update it). */
  binaryVersion: string | null
  /** The release the plugin installs (its own version). */
  version: string
  /** Whether a release build exists for this machine. */
  canInstall: boolean
  /** Relays running on this machine that serve no bot yet: one click links one. */
  candidates: { url: string; botName: string; version: string }[]
  /** The plugin's own program folder, what Install changes on the PATH, and whether it holds one. */
  own: { folder: string; path: string; installed: boolean }
  /** The found orca-relay is older than the release the plugin installs. */
  updateAvailable?: boolean
}

/** What a WhatsApp connector waits for while it pairs. */
export type Pairing = {
  state: string
  /** `qr`: scan `qr` (SVG path data on a `size` grid); `code`: type `value` on the phone. */
  kind: 'qr' | 'code' | null
  value?: string
  qr?: { size: number; path: string }
}

/** A webhook of the bot in Orca, as `orca webhooks list` names it. */
export type WebhookHook = { id: string; automation: string | null; state: string | null; deletable: boolean }

/** The bot's webhooks in Orca; `available` is false when Orca's CLI could not be asked. */
export type WebhookInfo = { available: boolean; hooks: WebhookHook[]; error: string | null }

/**
 * What a removal would do with a bot's webhook. `known`: the relay's saved URL names it. `only`: the
 * URL does not, but this is the one webhook the bot has, for the owner to decide. `unknown`: nothing
 * says which one it was, so all are left.
 */
export type RemovalWebhook = { botId: string; bot: string } & (
  | { state: 'none' | 'unknown' }
  | { state: 'known'; hookId: string; name: string | null }
  | { state: 'only'; hookId: string; name: string }
)

/** A Telegram bot token checked with Telegram (getMe). */
export type TokenCheck = { ok: true; username: string; name: string } | { ok: false; reason: string }

/** A relay the panel set up whose bot Orca does not have (any more), to remove by hand. */
export type LeftRelay = {
  botId: string
  bot: string
  /** Why it was not removed by itself: Orca does not list the bot on this computer, and it may be
   *  another profile's; messages wait that stopping it would send; or removing it failed. */
  why: 'unlisted' | 'waiting' | 'failed'
  /** What failed. */
  error?: string
  mode: RelayMode
  /** The bot is in the relay for several: only the bot goes, not the relay. */
  shared?: boolean
  /** Stopping this one sends the messages that wait to its webhook: how many (null: not known). */
  sends?: number | null
}

/** A bot of this computer. `unlisted`: a relay has it and Orca does not list it. */
export type BotRow = Bot & { unlisted?: boolean }

/** One relay: `key` names it in requests (its bot's ID, or the shared relay's own key). */
export type RelayRow = {
  key: string
  shared: boolean
  bots: string[]
  link: LinkInfo
  relay: RelayShown | null
  error: string | null
  /** The orca-relay program it runs, or would run. */
  program: Pick<Setup, 'binary' | 'binaryVersion' | 'updateAvailable'>
  /** Its relay.toml, when it is on this computer. */
  configFile?: string
}

/** What the panel shows: every bot and every relay, whichever bot is selected. No token is ever
 *  part of it. `left`: only when there are any. */
export type View = {
  /** The bot selected in Orca, or null, with the reason when Orca did not say. */
  selected: string | null
  reason?: string
  bots: BotRow[]
  relays: RelayRow[]
  setup: Setup
  left?: LeftRelay[]
  /** Only when there are any. */
  moves?: MoveRow[]
  /** Files in which the shared relay noted a move, and which nobody can read any more. Only when
   *  there are any: until they are set aside nothing is moved, updated or removed. */
  unreadableMoves?: string[]
  /** Why the shared relay cannot be looked after now. */
  problem?: string
}

/** A relay as a confirmation showed it (`shownAs`): what was confirmed is refused for another one.
 *  `connections`: absent when it did not answer. */
export type ShownRelay = { bots: string[]; connections?: string[]; configFile?: string }

export type RelaySettings = {
  echo: boolean
  quietMs: number
  envManaged: string[]
  /** Whether the webhook URL and its signing secret are set (never their values). */
  webhookUrl: boolean
  webhookSigned: boolean
}

export type SettingsEdit = {
  botId: string
  echo?: boolean
  quietMs?: number
  orcaBotId?: string
  botName?: string
  webhookUrl?: string
  clearOrcaHook?: string
  transcription?: TranscriptionEdit
  /** The signing secret Orca made for the webhook (`whsec_...`); `''` removes it. */
  webhookSigningKey?: string
}

export type ConnectorEdit = {
  relay: string
  id: string
  /** The connection as the panel showed it (`seenOf`): refused when it changed since. */
  seen?: string
  /** In a relay for several bots: who has the private chats (`''`: nobody), and the groups that change. */
  bot?: string
  routes?: RouteEdit[]
  preset?: Preset
  enabled?: boolean
  allowed?: string[]
  /** People and groups to add or take out, whatever the lists hold when the relay saves. */
  addAllowed?: string[]
  removeAllowed?: string[]
  addGroups?: string[]
  removeGroups?: string[]
  /** Telegram bot token; left out keeps the saved one. */
  token?: string
  groups?: GroupMode
  allowedGroups?: string[]
  groupSenders?: 'allowed' | 'anyone'
  autoLeave?: boolean
  autoLeaveMinutes?: number
  /** The digest of a review the owner approved: adds that connector on `channel`, or approves a
   *  changed one again. Only a relay on this machine takes it, and `settings` too. */
  review?: string
  channel?: string
  /** The connector's own settings that change; `null` clears one. */
  settings?: Record<string, string | number | boolean | null>
}

type BotInput = { botId: string }
/** The relay a request is about, by its key. */
type RelayInput = { relay: string }
/** A connection of a relay, as the panel showed it. */
type ConnectionInput = RelayInput & { id: string; seen?: string }

declare module 'orca' {
  interface PluginRequests {
    /** Every bot and every relay of this computer, and those linked to it. */
    'relay.view': { output: View }
    /** Downloads orca-relay (checked against its release's SHA-256) when it is missing. */
    'relay.install': { input: Partial<RelayInput>; output: View }
    /** Deletes the programs Install downloaded and its PATH change; refused while a relay exists. */
    'relay.removeProgram': { input: Record<string, never>; output: View }
    'relay.checkUpgrade': { input: RelayInput; output: { version: string; running: string } | null }
    'relay.upgrade': { input: RelayInput & { version: string; running: string }; output: View }
    'relay.reviewLocalBuild': { input: RelayInput & { path: string }; output: LocalRelayBuild }
    /** Shows the system's open-file dialog for an orca-relay build; `supported: false` when this system has none. */
    'relay.pickLocalBuild': { input: RelayInput; output: { path: string | null; supported: boolean } }
    'relay.useLocalBuild': { input: RelayInput & { reviewId: string; trusted: boolean }; output: View }
    /** Sets up a new relay for the bot and starts it in the chosen mode. */
    'relay.create': { input: BotInput & { mode: RelayMode }; output: View }
    /** Links a relay running on this machine to the bot (no token typed). */
    'relay.pair': { input: BotInput & { url: string }; output: View }
    /** Links a relay on another machine by its URL and admin token. */
    'relay.linkRemote': { input: BotInput & { url: string; token: string }; output: View }
    /** Unlinks the bot's relay (the relay keeps running). */
    'relay.unlink': { input: RelayInput; output: View }
    /** Switches how a relay the plugin set up runs; same relay, same configuration. */
    'relay.setMode': { input: RelayInput & { mode: RelayMode }; output: View }
    'relay.start': { input: RelayInput; output: View }
    /** `seen`: what the confirmation showed, when there was one. */
    'relay.stop': { input: RelayInput & { seen?: ShownRelay }; output: View }
    /** Adds or changes a channel on the bot's relay, then waits for the relay to come back. */
    'relay.saveConnector': { input: ConnectorEdit; output: View }
    /** Shows the system's dialog for a connector's folder or program, or a path setting. */
    'relay.pickConnectorPath': { input: RelayInput & { kind: 'folder' | 'program' }; output: { path: string | null; supported: boolean } }
    /** Reads a connector folder or program, and says what it would run. Runs nothing. */
    'relay.reviewConnector': { input: RelayInput & { path: string; args?: string[] }; output: ReviewAnswer }
    /** Installs a reviewed connector's dependencies, or checks that it works. */
    'relay.startConnectorJob': { input: RelayInput & { kind: Job['kind']; review: string }; output: Job }
    'relay.connectorJob': { input: RelayInput & { id: string }; output: Job }
    'relay.cancelConnectorJob': { input: RelayInput & { id: string }; output: Job }
    /** Changes relay-wide behavior, then waits for the relay to come back. */
    'relay.saveSettings': { input: SettingsEdit; output: View }
    'relay.transcriptionHost': { input: RelayInput & { directory?: string }; output: TranscriptionHost }
    'relay.transcriptionAcceleration': { input: RelayInput; output: NonNullable<WhisperHardware['accelerator']> | null }
    'relay.downloadModel': { input: RelayInput & { model: ModelId; directory: string }; output: ModelDownload }
    /** Checks a program or model path on the relay's computer before it is saved. */
    'relay.checkTranscriptionPath': { input: RelayInput & { kind: PathKind; path: string }; output: PathCheck }
    /** Shows the system's open-file dialog; `supported: false` when this system has none. */
    'relay.pickTranscriptionPath': { input: RelayInput & { kind: PathKind | 'folder' }; output: { path: string | null; supported: boolean } }
    'relay.modelDownload': { input: RelayInput; output: ModelDownload }
    'relay.cancelModelDownload': { input: RelayInput; output: ModelDownload }
    /** Removes a channel from the bot's relay, then waits for the relay to come back. */
    'relay.removeConnector': { input: ConnectionInput; output: View }
    /** Turns on a bot or a connection that waits after repeated crashes. */
    'relay.turnOn': { input: RelayInput & { kind: 'bots' | 'connectors'; id: string }; output: View }
    /** The transcription programs and model, one set per relay. */
    'relay.savePrograms': { input: RelayInput & { transcription: TranscriptionEdit }; output: View }
    /** The QR code or code a pairing connector waits for. */
    'relay.pairing': { input: RelayInput & { id: string }; output: Pairing }
    /** The selected bot's webhooks in Orca (`orca webhooks list`). */
    'relay.webhooks': { input: BotInput; output: WebhookInfo }
    /** Clears the relay's saved webhook, and deletes its automation in Orca when it is only for
     *  this relay (`deleted`); `notice` says why it was left. */
    'relay.deleteWebhook': { input: BotInput & { hookId: string }; output: View & { deleted: boolean; notice?: string } }
    /** What removing a relay, or taking one bot out of the shared one, would do with the webhooks. */
    'relay.removalWebhooks': { input: RelayInput & { botId?: string }; output: { webhooks: RemovalWebhook[] } }
    /** Removes the relay the panel set up for the selected bot: webhook automation (unless kept),
     *  service, tool, data and settings. `expectedHookId` is the webhook the confirmation named
     *  (null: none, absent: not known), `alsoDelete` the ones the owner chose where the saved URL
     *  names none (`only` above). `notice` says why a webhook was left. `seen` must be there for
     *  the shared relay. */
    'relay.removeRelay': {
      input: RelayInput & { keepWebhook?: boolean; expectedHookId?: string | null; expectedHookIds?: string[]; alsoDelete?: string[]; seen?: ShownRelay }
      output: View & { notice?: string }
    }
    /** Takes a bot out of the relay for several: webhook automation (unless kept), tool, settings and
     *  data. The connections stay, with nobody who answers there. */
    'relay.removeBot': { input: BotInput & { keepWebhook?: boolean; expectedHookId?: string | null; alsoDelete?: string[] }; output: View & { notice?: string } }
    /** What moving a relay of one bot into the shared one changes. `config`: its settings file.
     *  Refused when it cannot move. `creates`: how the shared relay, made first, will run. */
    'relay.checkMove': { input: { config: string }; output: { notes: string[]; creates?: RelayMode } }
    /** Notes that a relay the panel did not set up is to move, once its owner stopped it. */
    'relay.prepareMove': { input: { config: string }; output: View }
    'relay.cancelMove': { input: { config: string }; output: View }
    /** Moves a relay of one bot into the shared one, which is made first when there is none. */
    'relay.move': { input: { config: string; botId?: string }; output: View }
    /** Takes a move back, also one that did not finish. `notice`: what the owner has to know or do. */
    'relay.undoMove': { input: { config: string; botId?: string }; output: View & { notice?: string } }
    /** Puts the unreadable notes away, with the logins no connection has, and gives each bot whose
     *  move they were about one relay again. `files`: as the confirmation showed them. Nothing is
     *  deleted; `notice` says where it is. */
    'relay.setAsideMoves': { input: { files: string[] }; output: View & { notice?: string } }
    /** Stops answering at the address of the old relay. */
    'relay.closeOldAddress': { input: { config: string }; output: View }
    /** Removes, on this computer only, a relay in `left`: no bot has to be selected. `shared`: as the
     *  confirmation said it. */
    'relay.removeLeft': { input: BotInput & { shared?: boolean }; output: View & { notice?: string } }
    /** Sends a test message through the path messages take now. */
    'relay.test': { input: BotInput; output: { via: string } }
    /** A one-time invite for a channel. */
    'relay.invite': { input: RelayInput & { id: string }; output: NewInvite }
    'relay.revokeInvite': { input: RelayInput & { id: string; invite: string }; output: View }
    /** Ignores a request, takes the ignore back, or forgets it. */
    'relay.markRequest': {
      input: RelayInput & { id: string; kind: 'person' | 'group'; request: string; action: 'ignore' | 'unignore' | 'forget' }
      output: View
    }
    /** Asks Telegram whether a bot token is valid (nothing is saved). */
    'relay.checkTelegram': { input: { token: string }; output: TokenCheck }
  }
  interface PluginPanelEvents {
    /** Something about a relay changed (state, settings, a new group): ask for the view again. */
    'relay.changed': Record<string, never>
  }
}
