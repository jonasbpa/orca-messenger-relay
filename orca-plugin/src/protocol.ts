// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.

/** The Orca bot selected in the left sidebar, from its home folder's bot.json. */
export type Bot = { id: string; name: string }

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
  secrets: { token?: boolean }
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
}

export type RelayInfo = {
  version: string
  botName: string
  editable: boolean
  readOnly: string | null
  connectors: Connector[]
  /** Relay-wide behavior; `envManaged` names the RELAY_* variables that decide instead. */
  settings: RelaySettings
  webhook: { configured: boolean; lastAttempt: string | null; lastDelivered: boolean | null }
  pending: { buffered: number }
}

/** What the panel shows. The admin token is never part of it. */
export type View =
  | { focus: 'none' }
  | { focus: 'unknown'; reason: string }
  | { focus: 'bot'; bot: Bot; link: null }
  | { focus: 'bot'; bot: Bot; link: { url: string }; relay: RelayInfo | null; error: string | null }

export type RelaySettings = { echo: boolean; quietMs: number; envManaged: string[] }

export type SettingsEdit = { botId: string; echo?: boolean; quietMs?: number }

export type ConnectorEdit = {
  botId: string
  id: string
  preset?: Preset
  enabled?: boolean
  allowed?: string[]
  /** Telegram bot token; left out keeps the saved one. */
  token?: string
  groups?: GroupMode
  allowedGroups?: string[]
  groupSenders?: 'allowed' | 'anyone'
}

declare module 'orca' {
  interface PluginRequests {
    /** The selected bot, its linked relay and the relay's channels. */
    'relay.view': { output: View }
    /** Links a relay to a bot after checking the URL and admin token against it. */
    'relay.link': { input: { botId: string; url: string; token: string }; output: View }
    /** Forgets a bot's relay (the relay itself is not touched). */
    'relay.unlink': { input: { botId: string }; output: View }
    /** Adds or changes a channel on the bot's relay, then waits for the relay to come back. */
    'relay.saveConnector': { input: ConnectorEdit; output: View }
    /** Changes relay-wide behavior, then waits for the relay to come back. */
    'relay.saveSettings': { input: SettingsEdit; output: View }
  }
}
