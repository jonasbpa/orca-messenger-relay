// What the panel decides without the DOM or the worker: which connectors belong to which tab,
// input checks, and what a pasted text is. Unit-tested in panel-logic.test.ts.
import type { Connector, ConnectorEdit, GroupMode, Preset, RelayInfo, TranscriptionInfo, View } from '../protocol'

export type TabId = 'home' | 'telegram' | 'whatsapp' | 'custom' | 'service' | 'settings'
export const TABS: { id: TabId; label: string }[] = [
  { id: 'home', label: 'Home' },
  { id: 'whatsapp', label: 'WhatsApp' },
  { id: 'telegram', label: 'Telegram' },
  { id: 'custom', label: 'Custom' },
  { id: 'service', label: 'Service' },
  { id: 'settings', label: 'Settings' }
]

export type Linked = Extract<View, { focus: 'bot'; link: { url: string } }>
export type Unlinked = Extract<View, { focus: 'bot'; link: null }>

/** The tab a connector lives on: the built-in presets by channel, the rest under Custom. */
export function tabOf(c: Connector): TabId {
  if (c.preset === 'telegram') return 'telegram'
  if (c.preset === 'whatsmeow' || c.preset === 'whatsapp-rust') return 'whatsapp'
  return 'custom'
}

export function connectorsOn(relay: RelayInfo | null, tab: TabId): Connector[] {
  return (relay?.connectors ?? []).filter((c) => tabOf(c) === tab)
}

/** Health of one connector, for a dot and a short label. */
export type Health = { tone: 'ok' | 'warn' | 'bad' | 'off'; label: string }

export function health(c: Connector): Health {
  if (!c.enabled) return { tone: 'off', label: 'Off' }
  switch (c.state) {
    case 'connected':
      return { tone: 'ok', label: 'Connected' }
    case 'pairing':
      return { tone: 'warn', label: 'Waiting to pair' }
    case 'disconnected':
      return { tone: 'warn', label: 'Reconnecting' }
    case 'loggedOut':
      return { tone: 'bad', label: 'Logged out' }
    case 'error':
      return { tone: 'bad', label: 'Error' }
    default:
      return { tone: 'warn', label: 'Starting' }
  }
}

/** A connector's problem, without the relay's "connector <id>: " prefix (the panel names it). */
export function problemText(c: Connector): string {
  const detail = (c.detail ?? '').trim()
  const prefix = `connector ${c.id}:`
  const text = detail.toLowerCase().startsWith(prefix.toLowerCase()) ? detail.slice(prefix.length).trim() : detail
  return text || health(c).label
}

/** The worst health of a tab's connectors, or null when it has none. */
export function tabHealth(relay: RelayInfo | null, tab: TabId): Health | null {
  const list = connectorsOn(relay, tab)
  if (list.length === 0) return null
  const order: Health['tone'][] = ['bad', 'warn', 'ok', 'off']
  return list.map(health).sort((a, b) => order.indexOf(a.tone) - order.indexOf(b.tone))[0]
}

/** The preset's usual id, or a free variant when a connector already has it. */
export function newId(base: string, taken: readonly { id: string }[]): string {
  const used = new Set(taken.map((c) => c.id.toLowerCase()))
  if (!used.has(base)) return base
  let n = 2
  while (used.has(`${base}-${n}`)) n++
  return `${base}-${n}`
}

/** One entry per line, comma or space. */
export function splitEntries(text: string): string[] {
  return text
    .split(/[\s,;]+/)
    .map((s) => s.trim())
    .filter(Boolean)
}

/**
 * Checks someone to allow on a channel. Telegram: a user id (digits). WhatsApp: a phone number
 * with its country code, stored as digits. Returns the value to store, or why it is refused.
 */
export function checkPerson(channel: string, raw: string): { value: string } | { error: string } {
  const t = raw.trim()
  if (!t) return { error: 'Type an ID first.' }
  if (channel === 'telegram') {
    if (/^\d{1,20}$/.test(t)) return { value: t }
    if (t.startsWith('@')) return { error: 'Use the numeric user ID, not the @username: message the bot and it replies with your ID.' }
    return { error: 'A Telegram user ID is digits only, like 123456789.' }
  }
  if (channel === 'whatsapp') {
    const digits = t.replace(/\D/g, '')
    if (/^[\d\s()+.-]+$/.test(t) && digits.length >= 6 && digits.length <= 20) return { value: digits }
    return { error: 'A phone number with its country code, like +1 555 010 0100.' }
  }
  // Other channels: what the relay takes, 1 to 64 printable characters.
  return t.length <= 64 && !/[\u0000-\u001f\u007f]/.test(t) ? { value: t } : { error: 'At most 64 printable characters.' }
}

/** A group id for a channel: Telegram groups are negative numbers, WhatsApp ones end in @g.us. */
export function checkGroup(channel: string, raw: string): { value: string } | { error: string } {
  const t = raw.trim()
  if (channel === 'telegram') {
    return /^-\d{1,20}$/.test(t) ? { value: t } : { error: 'Telegram group IDs are negative numbers, like -1001234567890.' }
  }
  if (channel === 'whatsapp') {
    return /^[\d-]{1,40}@g\.us$/.test(t) ? { value: t } : { error: 'WhatsApp group IDs end in @g.us.' }
  }
  return t ? { value: t } : { error: 'Type a group ID.' }
}

/** The webhook URL in a text, or null. */
export function webhookUrl(raw: string): string | null {
  try {
    const url = new URL(raw.trim())
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.toString() : null
  } catch {
    return null
  }
}

/** Why a text is not a signing secret, or null when it is one (or there is nothing yet). */
export function secretProblem(raw: string): string | null {
  const t = raw.trim()
  if (!t || /^whsec_[A-Za-z0-9+/=_-]{16,}$/.test(t)) return null
  return t.startsWith('whsec_') ? 'That signing secret looks cut short. Copy it again.' : 'A signing secret starts with whsec_.'
}

/** Takes a signing secret out of a text pasted as the URL, so that field never keeps one. */
export function takeSecret(raw: string): { rest: string; secret: string } {
  const secrets = /whsec_[A-Za-z0-9+/=_-]*/g
  return { rest: raw.replace(secrets, '').trim(), secret: raw.match(secrets)?.[0] ?? '' }
}

/** Splits a command line into words; "double" or 'single' quotes keep spaces in one word. */
export function splitCommand(line: string): string[] {
  const out: string[] = []
  let word = ''
  let quote: string | null = null
  let started = false
  for (const ch of line.trim()) {
    if (quote) {
      if (ch === quote) quote = null
      else word += ch
    } else if (ch === '"' || ch === "'") {
      quote = ch
      started = true
    } else if (/\s/.test(ch)) {
      if (started) out.push(word)
      word = ''
      started = false
    } else {
      word += ch
      started = true
    }
  }
  if (started) out.push(word)
  return out
}

/** A connector id: letters, digits, - or _, as the relay accepts. */
export function checkId(id: string, taken: readonly { id: string }[]): string | null {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return 'Letters, digits, - or _ (up to 64).'
  if (taken.some((c) => c.id.toLowerCase() === id.toLowerCase())) return 'Another channel has this ID.'
  return null
}

/** The connector's form, as the panel edits it before saving. */
export type Draft = {
  allowed: string[]
  personInput: string
  personError: string | null
  groupMode: GroupMode
  groups: string[]
  groupInput: string
  groupError: string | null
  anyone: boolean
}

export function draftOf(c: Connector): Draft {
  return {
    allowed: [...c.allowed],
    personInput: '',
    personError: null,
    groupMode: c.groups.mode,
    groups: [...c.groups.allowed],
    groupInput: '',
    groupError: null,
    anyone: c.groups.senders === 'anyone'
  }
}

const same = (a: readonly string[], b: readonly string[]) => a.join('\n') === b.join('\n')

/** The fields a save sends: only what differs from the connector. */
export function changes(c: Connector, d: Draft): Omit<ConnectorEdit, 'botId' | 'id'> {
  const senders = d.anyone ? 'anyone' : 'allowed'
  const groups = groupsSupported(c)
  return {
    ...(same(d.allowed, c.allowed) ? {} : { allowed: d.allowed }),
    ...(groups && d.groupMode !== c.groups.mode ? { groups: d.groupMode } : {}),
    ...(groups && !same(d.groups, c.groups.allowed) ? { allowedGroups: d.groups } : {}),
    ...(groups && senders !== c.groups.senders ? { groupSenders: senders } : {})
  }
}

export function dirty(c: Connector, d: Draft | undefined): boolean {
  return !!d && Object.keys(changes(c, d)).length > 0
}

const GROUP_PRESETS: readonly (Preset | null)[] = ['telegram', 'whatsmeow', 'whatsapp-rust']

export function groupsSupported(c: Connector): boolean {
  return c.groupsSupported ?? GROUP_PRESETS.includes(c.preset)
}

/** A time as "5 min ago". */
export function ago(at: number, now: number): string {
  const s = Math.max(0, Math.round((now - at) / 1000))
  if (s < 45) return 'just now'
  const m = Math.round(s / 60)
  if (m < 60) return `${m} min ago`
  const hrs = Math.round(m / 60)
  if (hrs < 24) return `${hrs} h ago`
  return `${Math.round(hrs / 24)} d ago`
}

/** The tab of the first channel set up, WhatsApp when there is none. */
function firstChannelTab(channels: Connector[]): TabId {
  return channels.length ? tabOf(channels[0]) : 'whatsapp'
}

/** The setup steps Home lists until each is done. */
export function checklist(v: Linked): { id: string; label: string; done: boolean; tab: TabId }[] {
  const relay = v.relay
  const channels = relay?.connectors.filter((c) => c.enabled) ?? []
  return [
    { id: 'relay', label: 'Relay running', done: !!relay, tab: 'service' },
    { id: 'webhook', label: 'Webhook connected (required)', done: !!relay?.webhook.configured, tab: 'settings' },
    { id: 'channel', label: 'A channel connected', done: channels.some((c) => c.state === 'connected'), tab: firstChannelTab(channels) },
    { id: 'people', label: 'Someone allowed to talk', done: channels.some((c) => c.allowed.length > 0), tab: firstChannelTab(channels) }
  ]
}

/** A relay that says it is not an official release program (older relays say nothing). */
export function localBuild(relay: RelayInfo | null | undefined): { title: string; path: string | null } | null {
  if (relay?.build?.official !== false) return null
  const path = relay.build.executable ?? null
  return { title: `Local build, not an official release${path ? `: ${path}` : ''}`, path }
}

/** What the relay says about a program: found, a configured path it cannot use, or nothing. */
export function toolStatus(t: TranscriptionInfo, kind: 'ffmpeg' | 'whisper'): { found: boolean; text: string } {
  const found = kind === 'ffmpeg' ? t.ffmpegFound : t.whisperFound
  const used = kind === 'ffmpeg' ? t.ffmpeg : t.whisper
  const configured = kind === 'ffmpeg' ? t.ffmpegConfigured : t.whisperConfigured
  const name = kind === 'ffmpeg' ? 'FFmpeg' : 'Whisper.cpp'
  if (found) return { found, text: used ? `${name} found at ${used}.` : `${name} found.` }
  // A bare name ("ffmpeg") means "look on PATH", not a configured path.
  if (configured && /[\\/]/.test(configured)) return { found, text: `${name}: configured path ${configured}: not found.` }
  return { found, text: `${name} is not installed on this computer.` }
}

/** The saved URL never comes back from the relay: only its public hook ID, so the rest is masked. */
export function maskedWebhookUrl(orcaHookId: string | null | undefined): string {
  return orcaHookId ? `https://connector.orca.dev/hooks/${orcaHookId}/••••••••` : '••••••••••••••••'
}

/** Languages Whisper transcribes well, by their Whisper code. */
export const LANGUAGES: [string, string][] = [
  ['auto', 'Detect automatically'], ['en', 'English'], ['pt', 'Portuguese'], ['es', 'Spanish'], ['fr', 'French'], ['de', 'German'],
  ['it', 'Italian'], ['nl', 'Dutch'], ['pl', 'Polish'], ['ru', 'Russian'], ['uk', 'Ukrainian'], ['tr', 'Turkish'], ['ar', 'Arabic'],
  ['hi', 'Hindi'], ['ja', 'Japanese'], ['ko', 'Korean'], ['zh', 'Chinese'], ['sv', 'Swedish'], ['da', 'Danish'], ['no', 'Norwegian'],
  ['fi', 'Finnish'], ['cs', 'Czech'], ['el', 'Greek'], ['he', 'Hebrew'], ['id', 'Indonesian'], ['vi', 'Vietnamese'], ['th', 'Thai'],
  ['ro', 'Romanian'], ['hu', 'Hungarian'], ['ca', 'Catalan']
]

export function languageOptions(current: string) {
  const known = LANGUAGES.some(([code]) => code === current)
  return [...LANGUAGES, ...(known || !current ? [] : [[current, current] as [string, string]])]
    .map(([value, label]) => ({ value, label, detail: value === 'auto' ? undefined : value }))
}
