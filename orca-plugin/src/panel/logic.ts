// What the panel decides without the DOM or the worker: which connectors belong to which tab,
// input checks, and what a pasted text is. Unit-tested in panel-logic.test.ts.
import type { BotRow, Connector, ConnectorEdit, ConnectorSetting, GroupMode, GroupRoute, IdField, Preset, RelayShown, Review, RouteEdit, TranscriptionInfo, View } from '../protocol'

export type TabId = 'connections' | 'bots' | 'relay'
export const TABS: { id: TabId; label: string }[] = [
  { id: 'connections', label: 'Connections' },
  { id: 'bots', label: 'Bots' },
  { id: 'relay', label: 'Relay' }
]

/** A connector and the relay it is in: two relays can each have one with the same ID. */
export type Connection = Connector & { relay: string }

/** What tells a connection from every other in the panel. */
export const keyOf = (c: Pick<Connection, 'relay' | 'id'>) => `${c.relay}/${c.id}`

export const connectionsOf = (view: View | null): Connection[] =>
  (view?.relays ?? []).flatMap((row) => (row.relay?.connectors ?? []).map((c) => ({ ...c, relay: row.key })))

/** `Nova`, `Nova and Lume`, `Nova, Lume and Atlas`. */
export const listed = (names: readonly string[]) =>
  names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`

/** The bots that answer anywhere on a connection, by ID. */
export const answering = (c: Connector): string[] =>
  [...new Set([c.bot, ...(c.routes ?? []).filter((r) => !r.closed).map((r) => r.bot)].filter((id): id is string => !!id))]

/** The kinds of connection the panel has a page for. */
export type Kind = 'telegram' | 'whatsapp' | 'custom'

/** The built-in presets by channel, the rest is the owner's own. */
export function kindOf(c: Connector): Kind {
  if (c.preset === 'telegram') return 'telegram'
  if (c.preset === 'whatsmeow' || c.preset === 'whatsapp-rust') return 'whatsapp'
  return 'custom'
}

/** What the owner calls a connector: its own name, the product's, or (added by hand) its ID. */
export function titleOf(c: Connector): string {
  if (c.preset === 'telegram') return 'Telegram'
  if (kindOf(c) === 'whatsapp') return 'WhatsApp'
  return c.name || c.id
}

/** Health of one connector, for a dot and a short label. */
export type Health = { tone: 'ok' | 'warn' | 'bad' | 'off'; label: string }

export function health(c: Connector): Health {
  if (!c.enabled) return { tone: 'off', label: 'Off' }
  if (c.held) return { tone: 'warn', label: 'Held' }
  if (c.custom?.problem || c.problem?.code === 'needsReview') return { tone: 'bad', label: 'Needs review' }
  if (c.problem?.code === 'settings') return { tone: 'warn', label: 'Not set up yet' }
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
  if (c.custom?.problem) return c.custom.problem.message
  if (c.problem) return c.problem.message
  const detail = (c.detail ?? '').trim()
  const prefix = `connector ${c.id}:`
  const text = detail.toLowerCase().startsWith(prefix.toLowerCase()) ? detail.slice(prefix.length).trim() : detail
  return text || health(c).label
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
export function checkPerson(channel: string, raw: string, field?: IdField | null): { value: string } | { error: string } {
  const t = raw.trim()
  if (!t) return { error: 'Type an ID first.' }
  if (field) return checkField(t, field)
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
  return checkField(t)
}

/** An ID of a connector of the owner's own: what the relay takes, 1 to 64 printable characters. */
function checkField(t: string, field?: IdField | null): { value: string } | { error: string } {
  if (field?.format === 'digits') {
    const digits = t.replace(/\D/g, '')
    return /^[\d\s()+.-]+$/.test(t) && digits.length > 0 && digits.length <= 40 ? { value: digits } : { error: 'Digits only; spaces, + and dashes are fine.' }
  }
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

/** A channel name, as the relay accepts: what bots name in replies. */
export function checkChannel(channel: string, taken: readonly { channel: string }[]): string | null {
  if (!/^[a-z0-9_-]{1,40}$/.test(channel)) return 'Lowercase letters, digits, - or _ (up to 40).'
  if (taken.some((c) => c.channel === channel)) return 'Another connector uses this channel.'
  return null
}

/** What can change in a connector without a new review, said before it is approved. */
export function unwatched(review: Pick<Review, 'watched'>): { tone: 'info' | 'warn'; text: string } {
  return review.watched?.entry
    ? { tone: 'info', text: 'Other code in the folder and installed packages can change without a new review.' }
    : { tone: 'warn', text: 'The command does not say which file it starts. Code in the folder and installed packages can change without a new review.' }
}

/** A command as text to read, with quotes around the parts that need them. It is never run as text. */
export function commandText(command: readonly string[]): string {
  return command.map((a) => (/^[^\s"']+$/.test(a) ? a : `"${a.replaceAll('"', '\\"')}"`)).join(' ')
}

/** Checks a typed setting before it is saved: the value to send (null clears it) or what is wrong. */
export function settingValue(setting: ConnectorSetting, raw: string): { value: string | number | null } | { error: string } {
  const t = setting.type === 'text' || setting.type === 'secret' ? raw : raw.trim()
  if (!t.trim()) return { value: null }
  if (setting.type !== 'number') return { value: t }
  const n = Number(t)
  return Number.isFinite(n) ? { value: n } : { error: 'A number.' }
}

/** A setting that must be filled in before the connector can start. */
export function missingSetting(setting: ConnectorSetting): boolean {
  const empty = setting.type === 'secret' ? !setting.set : (setting.value ?? setting.default ?? '') === ''
  return !!setting.required && empty
}

/**
 * What the owner changed and the relay has not answered yet, over the connector as the relay
 * shows it. People and groups are kept one by one (true: added, false: taken out), so somebody
 * let in meanwhile stays in.
 */
export type Draft = {
  people: Record<string, boolean>
  groups: Record<string, boolean>
  groupMode?: GroupMode
  anyone?: boolean
  /** In a relay for several bots: who has the private chats, and each group that changes. */
  bot?: string
  routes?: Record<string, Omit<RouteEdit, 'id'>>
  personInput: string
  personError: string | null
  groupInput: string
  groupError: string | null
}

export const emptyDraft = (): Draft => ({ people: {}, groups: {}, personInput: '', personError: null, groupInput: '', groupError: null })

const overlay = (list: readonly string[], marks: Record<string, boolean>) => [
  ...list.filter((x) => marks[x] !== false),
  ...Object.keys(marks).filter((x) => marks[x] && !list.includes(x))
]

/** The connector's people and groups as the panel shows them: saved, with the changes on top. */
export function shown(c: Connector, d: Draft): { allowed: string[]; groups: string[]; groupMode: GroupMode; anyone: boolean } {
  return {
    allowed: overlay(c.allowed, d.people),
    groups: overlay(c.groups.allowed, d.groups),
    groupMode: d.groupMode ?? c.groups.mode,
    anyone: d.anyone ?? c.groups.senders === 'anyone'
  }
}

/** The groups of a connection for several bots, with the changes on top. */
export function shownRoutes(c: Connector, d: Draft): GroupRoute[] {
  const edits = d.routes ?? {}
  const kept = (c.routes ?? []).filter((r) => !edits[r.id]?.remove).map((r) => routed(r, edits[r.id]))
  const added = Object.keys(edits).filter((id) => !edits[id].remove && !c.routes?.some((r) => r.id === id))
    .map((id) => routed({ id, bot: d.bot ?? c.bot ?? null, read: 'mentions', senders: 'allowed' }, edits[id]))
  return [...kept, ...added]
}

const routed = (r: GroupRoute, edit: Omit<RouteEdit, 'id'> | undefined): GroupRoute => ({
  ...r, read: edit?.read ?? r.read, senders: edit?.senders ?? r.senders, bot: edit?.bot === undefined ? r.bot : edit.bot || null
})

export const shownBot = (c: Connector, d: Draft): string | null => (d.bot === undefined ? c.bot ?? null : d.bot || null)

/** Whether groups of this connection have another bot than its private chats. */
export const hasSeveral = (bot: string | null, routes: GroupRoute[]) => routes.some((r) => r.bot !== null && r.bot !== bot)

/** The bots that answer on a connection, private chats first. */
export function answeringBots(c: Connector, relayBots: readonly string[]): string[] {
  if (!c.routes) return [...relayBots]
  return [...new Set([c.bot, ...c.routes.map((r) => r.bot)].filter((id): id is string => !!id))]
}

export const nameOf = (bots: readonly BotRow[], id: string) => bots.find((b) => b.id === id)?.name ?? id

/** What a save of the groups still has to send, one entry per group. */
function routeEdits(c: Connector, d: Draft): RouteEdit[] {
  return Object.entries(d.routes ?? {}).flatMap(([id, edit]) => {
    const now = c.routes?.find((r) => r.id === id)
    if (edit.remove) return now ? [{ id, remove: true }] : []
    // An entry with a mistake is written anew, whatever it seems to say.
    if (!now || now.closed) return [{ id, ...edit }]
    const left: RouteEdit = { id }
    if (edit.bot !== undefined && edit.bot !== (now.bot ?? '')) left.bot = edit.bot
    if (edit.read !== undefined && edit.read !== now.read) left.read = edit.read
    if (edit.senders !== undefined && edit.senders !== now.senders) left.senders = edit.senders
    return Object.keys(left).length > 1 ? [left] : []
  })
}

/** The fields a save sends: only what differs from the connector. */
export function changes(c: Connector, d: Draft): Omit<ConnectorEdit, 'relay' | 'seen' | 'id'> {
  const picked = (marks: Record<string, boolean>, list: readonly string[], add: boolean) =>
    Object.keys(marks).filter((x) => marks[x] === add && list.includes(x) !== add)
  const some = (key: string, list: string[]) => (list.length ? { [key]: list } : {})
  if (c.routes) {
    const routes = routeEdits(c, d)
    return {
      ...some('addAllowed', picked(d.people, c.allowed, true)),
      ...some('removeAllowed', picked(d.people, c.allowed, false)),
      ...(d.bot !== undefined && d.bot !== (c.bot ?? '') ? { bot: d.bot } : {}),
      ...(routes.length ? { routes } : {})
    }
  }
  const groups = groupsSupported(c)
  return {
    ...some('addAllowed', picked(d.people, c.allowed, true)),
    ...some('removeAllowed', picked(d.people, c.allowed, false)),
    ...(groups && d.groupMode !== undefined && d.groupMode !== c.groups.mode ? { groups: d.groupMode } : {}),
    ...some('addGroups', picked(d.groups, c.groups.allowed, true)),
    ...some('removeGroups', picked(d.groups, c.groups.allowed, false)),
    ...(groups && d.anyone !== undefined && d.anyone !== (c.groups.senders === 'anyone') ? { groupSenders: d.anyone ? 'anyone' : 'allowed' } : {})
  }
}

/** Whether a draft holds any change, sent or not; typed text is none. */
export function hasChanges(d: Draft): boolean {
  return Object.keys(d.people).length > 0 || Object.keys(d.groups).length > 0 || d.groupMode !== undefined || d.anyone !== undefined ||
    d.bot !== undefined || Object.keys(d.routes ?? {}).length > 0
}

/** The draft without what `sent` already carried, unless the owner changed it again since. */
export function without(d: Draft, sent: Draft): Draft {
  const left = (now: Record<string, boolean>, gone: Record<string, boolean>) =>
    Object.fromEntries(Object.entries(now).filter(([k, v]) => gone[k] !== v))
  return {
    ...d,
    people: left(d.people, sent.people),
    groups: left(d.groups, sent.groups),
    groupMode: d.groupMode === sent.groupMode ? undefined : d.groupMode,
    anyone: d.anyone === sent.anyone ? undefined : d.anyone,
    bot: d.bot === sent.bot ? undefined : d.bot,
    routes: Object.fromEntries(Object.entries(d.routes ?? {}).filter(([id, edit]) => JSON.stringify(sent.routes?.[id]) !== JSON.stringify(edit)))
  }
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

/** A relay that says it is not an official release program (older relays say nothing). */
export function localBuild(relay: Pick<RelayShown, 'build'> | null | undefined): { title: string; path: string | null } | null {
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
