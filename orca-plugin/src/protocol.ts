// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
import type { ModelFile, ModelId, WhisperHardware } from './transcription-models'
import type { ModelDownload, PathCheck, PathKind } from './transcription'

/** The Orca bot selected in the left sidebar, from its home folder's bot.json. */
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
  /** Stopping this one sends the messages that wait to its webhook: how many (null: not known). */
  sends?: number | null
}

/** What the panel shows. No token is ever part of it. `left`: only when there are any. */
export type View = { left?: LeftRelay[] } & (
  | { focus: 'none' }
  | { focus: 'unknown'; reason: string }
  | { focus: 'bot'; bot: Bot; link: null; setup: Setup }
  | { focus: 'bot'; bot: Bot; link: LinkInfo; relay: RelayInfo | null; error: string | null; setup: Setup }
)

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
  botId: string
  id: string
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

declare module 'orca' {
  interface PluginRequests {
    /** The selected bot, its relay and the relay's channels. */
    'relay.view': { output: View }
    /** Downloads orca-relay (checked against its release's SHA-256) when it is missing. */
    'relay.install': { input: BotInput; output: View }
    /** Deletes the programs Install downloaded and its PATH change; refused while a relay exists. */
    'relay.removeProgram': { input: BotInput; output: View }
    'relay.checkUpgrade': { input: BotInput; output: { version: string; running: string } | null }
    'relay.upgrade': { input: BotInput & { version: string; running: string }; output: View }
    'relay.reviewLocalBuild': { input: BotInput & { path: string }; output: LocalRelayBuild }
    /** Shows the system's open-file dialog for an orca-relay build; `supported: false` when this system has none. */
    'relay.pickLocalBuild': { input: BotInput; output: { path: string | null; supported: boolean } }
    'relay.useLocalBuild': { input: BotInput & { reviewId: string; trusted: boolean }; output: View }
    /** Sets up a new relay for the bot and starts it in the chosen mode. */
    'relay.create': { input: BotInput & { mode: RelayMode }; output: View }
    /** Links a relay running on this machine to the bot (no token typed). */
    'relay.pair': { input: BotInput & { url: string }; output: View }
    /** Links a relay on another machine by its URL and admin token. */
    'relay.linkRemote': { input: BotInput & { url: string; token: string }; output: View }
    /** Unlinks the bot's relay (the relay keeps running). */
    'relay.unlink': { input: BotInput; output: View }
    /** Switches how a relay the plugin set up runs; same relay, same configuration. */
    'relay.setMode': { input: BotInput & { mode: RelayMode }; output: View }
    'relay.start': { input: BotInput; output: View }
    'relay.stop': { input: BotInput; output: View }
    /** Adds or changes a channel on the bot's relay, then waits for the relay to come back. */
    'relay.saveConnector': { input: ConnectorEdit; output: View }
    /** Shows the system's dialog for a connector's folder or program, or a path setting. */
    'relay.pickConnectorPath': { input: BotInput & { kind: 'folder' | 'program' }; output: { path: string | null; supported: boolean } }
    /** Reads a connector folder or program, and says what it would run. Runs nothing. */
    'relay.reviewConnector': { input: BotInput & { path: string; args?: string[] }; output: ReviewAnswer }
    /** Installs a reviewed connector's dependencies, or checks that it works. */
    'relay.startConnectorJob': { input: BotInput & { kind: Job['kind']; review: string }; output: Job }
    'relay.connectorJob': { input: BotInput & { id: string }; output: Job }
    'relay.cancelConnectorJob': { input: BotInput & { id: string }; output: Job }
    /** Changes relay-wide behavior, then waits for the relay to come back. */
    'relay.saveSettings': { input: SettingsEdit; output: View }
    'relay.transcriptionHost': { input: BotInput & { directory?: string }; output: TranscriptionHost }
    'relay.transcriptionAcceleration': { input: BotInput; output: NonNullable<WhisperHardware['accelerator']> | null }
    'relay.downloadModel': { input: BotInput & { model: ModelId; directory: string }; output: ModelDownload }
    /** Checks a program or model path on the relay's computer before it is saved. */
    'relay.checkTranscriptionPath': { input: BotInput & { kind: PathKind; path: string }; output: PathCheck }
    /** Shows the system's open-file dialog; `supported: false` when this system has none. */
    'relay.pickTranscriptionPath': { input: BotInput & { kind: PathKind | 'folder' }; output: { path: string | null; supported: boolean } }
    'relay.modelDownload': { input: BotInput; output: ModelDownload }
    'relay.cancelModelDownload': { input: BotInput; output: ModelDownload }
    /** Removes a channel from the bot's relay, then waits for the relay to come back. */
    'relay.removeConnector': { input: BotInput & { id: string }; output: View }
    /** The QR code or code a pairing connector waits for. */
    'relay.pairing': { input: BotInput & { id: string }; output: Pairing }
    /** The selected bot's webhooks in Orca (`orca webhooks list`). */
    'relay.webhooks': { input: BotInput; output: WebhookInfo }
    /** Clears the relay's saved webhook, and deletes its automation in Orca when it is only for
     *  this relay (`deleted`); `notice` says why it was left. */
    'relay.deleteWebhook': { input: BotInput & { hookId: string }; output: View & { deleted: boolean; notice?: string } }
    /** Removes the relay the panel set up for the selected bot: webhook automation (unless kept),
     *  service, tool, data and settings. `expectedHookId` is the webhook the confirmation named
     *  (null: none, absent: not known). `notice` says why a webhook was left. */
    'relay.removeRelay': { input: BotInput & { keepWebhook?: boolean; expectedHookId?: string | null }; output: View & { notice?: string } }
    /** Removes, on this computer only, a relay in `left`: no bot has to be selected. */
    'relay.removeLeft': { input: BotInput; output: View & { notice?: string } }
    /** Sends a test message through the path messages take now. */
    'relay.test': { input: BotInput; output: { via: string } }
    /** A one-time invite for a channel. */
    'relay.invite': { input: BotInput & { id: string }; output: NewInvite }
    'relay.revokeInvite': { input: BotInput & { id: string; invite: string }; output: View }
    /** Ignores a request, takes the ignore back, or forgets it. */
    'relay.markRequest': {
      input: BotInput & { id: string; kind: 'person' | 'group'; request: string; action: 'ignore' | 'unignore' | 'forget' }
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
