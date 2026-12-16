// The Messenger Relay panel: follows the bot selected in Orca's left sidebar, sets up its
// orca-relay (as a logon service or inside Orca) and shows and edits the relay's channels.
// Built from Orca's own components only, so it takes Orca's theme, spacing and type like the
// built-in panels.
import {
  atom,
  Badge,
  Checkbox,
  Button,
  Callout,
  Card,
  Code,
  Collapsible,
  EmptyState,
  Field,
  Input,
  KeyValue,
  List,
  ListItem,
  on,
  plugin,
  read,
  RelativeTime,
  RadioGroup,
  Row,
  Select,
  set,
  Skeleton,
  Spinner,
  Stack,
  Switch,
  Text,
  Textarea,
  type PanelContext
} from 'orca'
import type { Bot, Connector, ConnectorEdit, GroupMode, Preset, RelayInfo, RelayMode, SeenGroup, Setup, View } from './protocol'
import { splitList } from './relay'

type Feedback = { tone: 'success' | 'danger'; text: string } | null
type Linked = Extract<View, { focus: 'bot'; link: { url: string } }>
type Unlinked = Extract<View, { focus: 'bot'; link: null }>

const DEFAULT_URL = 'http://127.0.0.1:7780'

const PRESETS: { value: Preset; label: string; channel: string; id: string }[] = [
  { value: 'telegram', label: 'Telegram', channel: 'telegram', id: 'telegram' },
  { value: 'whatsmeow', label: 'WhatsApp (whatsmeow, recommended)', channel: 'whatsapp', id: 'whatsapp' },
  { value: 'whatsapp-rust', label: 'WhatsApp (built in, experimental)', channel: 'whatsapp', id: 'whatsapp' }
]

const view = atom<View | null>(null)
const busy = atom(false)
const feedback = atom<Feedback>(null)
/** The connector being edited, `new` for one being added, or null. */
const editing = atom<string | null>(null)
const formPreset = atom<Preset>('telegram')
const formAllowed = atom('')
const formToken = atom('')
const formGroupMode = atom<GroupMode>('off')
/** Group ids ticked in the form. */
const formGroups = atom<string[]>([])
const formMoreGroups = atom('')
const formGroupAnyone = atom(false)
const linkUrl = atom(DEFAULT_URL)
const linkToken = atom('')
const setupMode = atom<RelayMode>('service')
const webhookUrl = atom('')
const webhookKey = atom('')

let request = 0

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function focusKey(v: View | null): string {
  return v?.focus === 'bot' ? `bot:${v.bot.id}` : (v?.focus ?? '')
}

/** Shows a worker answer, unless a newer request started meanwhile. */
function show(next: View, mine: number): void {
  if (mine !== request) return
  if (focusKey(read(view)) !== focusKey(next)) {
    set(editing, null)
    set(feedback, null)
    set(linkToken, '')
  }
  set(view, next)
}

async function refresh(): Promise<void> {
  const mine = ++request
  try {
    show(await plugin.request('relay.view'), mine)
  } catch (err) {
    if (mine === request) set(view, { focus: 'unknown', reason: errorText(err) })
  }
}

async function act(work: () => Promise<View>, done: string): Promise<void> {
  set(busy, true)
  set(feedback, null)
  const mine = ++request
  try {
    const next = await work()
    show(next, mine)
    const failed = next.focus === 'bot' && next.link !== null && next.error !== null
    set(feedback, failed ? null : { tone: 'success', text: done })
    return
  } catch (err) {
    set(feedback, { tone: 'danger', text: errorText(err) })
  } finally {
    set(busy, false)
  }
}

function linkRemote(bot: Bot): Promise<void> {
  return act(async () => {
    const next = await plugin.request('relay.linkRemote', { botId: bot.id, url: read(linkUrl), token: read(linkToken) })
    set(linkToken, '')
    return next
  }, 'Relay linked.')
}

/** Starting, installing and switching wait for a relay to come up: give the worker time. */
const SLOW = { timeoutMs: 120000 }

function startEdit(c: Connector | null, all: readonly Connector[] = []): void {
  const free = PRESETS.find((p) => !all.some((x) => x.enabled && x.channel === p.channel))
  set(formPreset, (free ?? PRESETS[0]).value)
  set(feedback, null)
  set(formToken, '')
  set(formGroupMode, c?.groups.mode ?? 'off')
  set(formGroups, c?.groups.allowed ?? [])
  set(formMoreGroups, '')
  set(formGroupAnyone, c?.groups.senders === 'anyone')
  if (c) {
    set(formAllowed, c.allowed.join('\n'))
    set(editing, c.id)
  } else {
    set(formAllowed, '')
    set(editing, 'new')
  }
}

function save(bot: Bot, edit: Omit<ConnectorEdit, 'botId'>, done: string): Promise<void> {
  return act(async () => {
    const next = await plugin.request('relay.saveConnector', { botId: bot.id, ...edit }, { timeoutMs: 60000 })
    set(editing, null)
    set(formToken, '')
    return next
  }, done)
}

/** The preset's usual id, or a free variant when a connector already has it. */
export function newId(base: string, taken: readonly Connector[]): string {
  const used = new Set(taken.map((c) => c.id.toLowerCase()))
  if (!used.has(base)) return base
  let n = 2
  while (used.has(`${base}-${n}`)) n++
  return `${base}-${n}`
}

/** The group fields of the form that differ from what the connector has (a new one: groups
 *  off), so a save writes only what the owner changed. */
function groupEdit(c: Connector | null): Pick<ConnectorEdit, 'groups' | 'allowedGroups' | 'groupSenders'> {
  const ids = [...read(formGroups), ...splitList(read(formMoreGroups))]
  const allowedGroups = ids.filter((id, i) => ids.indexOf(id) === i)
  const groups = read(formGroupMode)
  const groupSenders = read(formGroupAnyone) ? 'anyone' : 'allowed'
  const was = c?.groups ?? { mode: 'off', allowed: [], senders: 'allowed' }
  return {
    ...(groups !== was.mode ? { groups } : {}),
    ...(allowedGroups.join('\n') !== was.allowed.join('\n') ? { allowedGroups } : {}),
    ...(groupSenders !== was.senders ? { groupSenders } : {})
  }
}

/** Presets whose connector can take part in groups. */
const GROUP_PRESETS: readonly (Preset | null)[] = ['telegram', 'whatsmeow']

function supportsGroups(c: Connector | null, preset: Preset | null): boolean {
  return c?.groupsSupported ?? GROUP_PRESETS.includes(preset)
}

function saveForm(bot: Bot, c: Connector | null, all: readonly Connector[]): Promise<void> {
  const token = read(formToken).trim()
  const allowed = splitList(read(formAllowed))
  if (c) {
    const groups = supportsGroups(c, c.preset) ? groupEdit(c) : {}
    return save(
      bot,
      { id: c.id, allowed, ...groups, ...(token ? { token } : {}) },
      'Saved. The relay restarted its channels.'
    )
  }
  const preset = PRESETS.find((p) => p.value === read(formPreset)) ?? PRESETS[0]
  const groups = supportsGroups(null, preset.value) ? groupEdit(null) : {}
  return save(
    bot,
    { id: newId(preset.id, all), preset: preset.value, allowed, enabled: true, ...groups, ...(token ? { token } : {}) },
    `${preset.channel === 'telegram' ? 'Telegram' : 'WhatsApp'} added. The relay restarted its channels.`
  )
}

export function setup(ctx: PanelContext): void {
  // Orca also fires it once with the current focus; the first refresh does not wait for it.
  ctx.subscriptions.push(
    on('workspace.changed', () => void refresh()),
    // The worker follows the relay's events: a channel connected, a group showed up, a restart.
    plugin.on('relay.changed', () => {
      if (!read(busy)) void refresh()
    })
  )
  void refresh()
}

function channelName(c: { channel: string }): string {
  if (c.channel === 'telegram') return 'Telegram'
  if (c.channel === 'whatsapp') return 'WhatsApp'
  return c.channel
}

function connectorKind(c: Connector): string {
  switch (c.preset) {
    case 'telegram':
      return 'Built-in Telegram connector'
    case 'whatsmeow':
      return 'whatsmeow connector'
    case 'whatsapp-rust':
      return 'Built-in WhatsApp connector (experimental)'
    default:
      return `${c.kind} connector`
  }
}

function stateBadge(c: Connector) {
  if (!c.enabled) return <Badge tone="neutral">Off</Badge>
  switch (c.state) {
    case 'connected':
      return <Badge tone="success">Connected</Badge>
    case 'pairing':
      return <Badge tone="warning">Waiting to pair</Badge>
    case 'disconnected':
      return <Badge tone="warning">Reconnecting</Badge>
    case 'loggedOut':
      return <Badge tone="danger">Logged out</Badge>
    case 'error':
      return <Badge tone="danger">Error</Badge>
    default:
      return <Badge tone="neutral">Starting</Badge>
  }
}

const GROUP_MODES: { value: GroupMode; label: string }[] = [
  { value: 'off', label: 'Not in groups' },
  { value: 'mentions', label: 'Only when mentioned or replied to' },
  { value: 'all', label: 'Every message' }
]

function groupsText(c: Connector): string {
  const { mode, allowed, senders } = c.groups
  if (mode === 'off') return 'Off'
  const names = allowed.map((id) => c.seenGroups?.find((g) => g.id === id)?.name ?? id)
  const how = mode === 'all' ? 'every message' : 'when mentioned'
  const who = senders === 'anyone' ? 'anyone' : 'allowed people'
  return names.length === 0 ? `No group allowed yet (${how})` : `${names.join(', ')} (${how}, ${who})`
}

/** The groups to offer: those allowed and those the bot got messages from, newest first. */
function groupChoices(c: Connector | null): SeenGroup[] {
  const seen = c?.seenGroups ?? []
  const missing = (c?.groups.allowed ?? [])
    .filter((id) => !seen.some((g) => g.id === id))
    .map((id) => ({ id, lastSeen: 0 }))
  return [...seen, ...missing]
}

function GroupFields({ c, telegram }: { c: Connector | null; telegram: boolean }) {
  const disabled = read(busy)
  const mode = read(formGroupMode)
  const ticked = read(formGroups)
  const choices = groupChoices(c)
  return (
    <Stack gap="sm">
      <Select
        label="Groups"
        value={mode}
        options={GROUP_MODES}
        disabled={disabled}
        onChange={(v) => set(formGroupMode, v as GroupMode)}
      />
      {mode !== 'off' && (
        <Stack gap="sm">
          {choices.length === 0 ? (
            <Text muted size="sm">
              Add the bot to a group and send a message there: the group then shows up here.
            </Text>
          ) : (
            <Field label="Allowed groups" description="The bot reads and answers only in the groups ticked here.">
              <Stack gap="xs">
                {choices.map((g) => (
                  <Checkbox
                    key={g.id}
                    label={g.name ?? g.id}
                    {...(g.name ? { description: g.id } : {})}
                    checked={ticked.includes(g.id)}
                    disabled={disabled}
                    onChange={(on) =>
                      set(formGroups, on ? [...ticked, g.id] : ticked.filter((id) => id !== g.id))
                    }
                  />
                ))}
              </Stack>
            </Field>
          )}
          <Field
            label="Other group ids"
            description={telegram ? 'One per line; Telegram group ids are negative numbers.' : 'One per line, ending in @g.us.'}
          >
            <Textarea
              label="Other group ids"
              labelHidden
              rows={2}
              value={read(formMoreGroups)}
              disabled={disabled}
              onChange={(v) => set(formMoreGroups, v)}
            />
          </Field>
          <Checkbox
            label="Anyone in these groups can talk to the bot"
            description="Off: only the people allowed above."
            checked={read(formGroupAnyone)}
            disabled={disabled}
            onChange={(on) => set(formGroupAnyone, on)}
          />
          {telegram && mode === 'all' && (
            <Text muted size="sm">
              To read every message, turn off the bot's privacy mode with /setprivacy in @BotFather.
            </Text>
          )}
        </Stack>
      )}
    </Stack>
  )
}

function whoText(c: Connector): string {
  if (c.allowed.length === 0) return 'Nobody yet'
  return c.allowed.join(', ')
}

function ConnectorEditor({ bot, connector, all }: { bot: Bot; connector: Connector | null; all: readonly Connector[] }) {
  const preset = connector?.preset ?? read(formPreset)
  const telegram = preset === 'telegram'
  const disabled = read(busy)
  return (
    <Stack gap="sm">
      {connector === null && (
        <Select
          label="Channel"
          value={read(formPreset)}
          options={PRESETS.map((p) => {
            // One enabled connector per channel: turn the other one off first.
            const busyChannel = all.some((c) => c.enabled && c.channel === p.channel)
            return { value: p.value, label: busyChannel ? `${p.label} (already on)` : p.label, disabled: busyChannel }
          })}
          disabled={disabled}
          onChange={(v) => set(formPreset, v as Preset)}
        />
      )}
      <Field
        label={telegram ? 'Telegram user ids' : 'Phone numbers'}
        description={
          telegram
            ? 'One per line. Message the bot on Telegram and it answers with your id.'
            : 'One per line, digits with the country code.'
        }
      >
        <Textarea
          label={telegram ? 'Telegram user ids' : 'Phone numbers'}
          labelHidden
          rows={3}
          value={read(formAllowed)}
          disabled={disabled}
          onChange={(v) => set(formAllowed, v)}
        />
      </Field>
      {supportsGroups(connector, preset) && <GroupFields c={connector} telegram={telegram} />}
      {telegram && (
        <Field
          label="Bot token"
          description={
            connector?.secrets.token
              ? 'Saved and hidden. Type a new token only to replace it.'
              : 'From @BotFather. It is stored in the relay\'s relay.toml and never shown again.'
          }
        >
          <Input
            label="Bot token"
            labelHidden
            type="password"
            placeholder={connector?.secrets.token ? 'Saved' : '123456:ABC...'}
            value={read(formToken)}
            disabled={disabled}
            onChange={(v) => set(formToken, v)}
          />
        </Field>
      )}
      <Row gap="xs">
        <Button variant="solid" tone="accent" disabled={disabled} onPress={() => saveForm(bot, connector, all)}>
          {connector ? 'Save' : 'Add channel'}
        </Button>
        <Button variant="ghost" disabled={disabled} onPress={() => set(editing, null)}>
          Cancel
        </Button>
      </Row>
    </Stack>
  )
}

function ConnectorCard({ bot, relay, c }: { bot: Bot; relay: RelayInfo; c: Connector }) {
  const locked = c.envManaged || !relay.editable
  const disabled = read(busy) || locked
  const open = read(editing) === c.id
  return (
    <Card title={channelName(c)} description={connectorKind(c)}>
      <Stack gap="sm">
        <Row justify="between" align="center">
          {stateBadge(c)}
          <Switch
            label="Enabled"
            checked={c.enabled}
            disabled={disabled}
            onChange={(checked) =>
              save(bot, { id: c.id, enabled: checked }, `${channelName(c)} turned ${checked ? 'on' : 'off'}.`)
            }
          />
        </Row>
        {c.enabled && c.state === 'pairing' && (
          <Callout tone="warning" icon="link">
            <Text>
              Link the WhatsApp account: run <Code>orca-relay pair {c.id}</Code> on the relay's machine.
            </Text>
          </Callout>
        )}
        {c.enabled && c.detail && c.state !== 'connected' && c.state !== 'pairing' && (
          <Text tone="danger" size="sm">
            {c.detail}
          </Text>
        )}
        {open ? (
          <ConnectorEditor bot={bot} connector={c} all={relay.connectors} />
        ) : (
          <Stack gap="xs">
            <KeyValue
              items={[
                { label: 'Who can talk', value: whoText(c) },
                ...(supportsGroups(c, c.preset) ? [{ label: 'Groups', value: groupsText(c) }] : []),
                ...(c.preset === 'telegram'
                  ? [{ label: 'Bot token', value: c.secrets.token ? 'Saved' : 'Missing' }]
                  : []),
                ...(c.lastInbound ? [{ label: 'Last message', value: new Date(c.lastInbound).toLocaleString() }] : [])
              ]}
            />
            {c.envManaged ? (
              <Text muted size="sm">
                Set by RELAY_* variables on the relay's machine; change it there.
              </Text>
            ) : (
              <Row>
                <Button variant="outline" size="sm" icon="edit" disabled={disabled} onPress={() => startEdit(c)}>
                  Edit
                </Button>
              </Row>
            )}
          </Stack>
        )}
      </Stack>
    </Card>
  )
}

const WAITS = [0, 3000, 8000, 15000, 30000]

function waitLabel(ms: number): string {
  if (ms === 0) return 'Send each message at once'
  return `${ms / 1000} seconds${ms === 8000 ? ' (default)' : ''}`
}

function Behavior({ bot, relay }: { bot: Bot; relay: RelayInfo }) {
  const { echo, quietMs, envManaged } = relay.settings
  const disabled = read(busy) || !relay.editable
  const waits = WAITS.includes(quietMs) ? WAITS : [...WAITS, quietMs].sort((a, b) => a - b)
  const saveSettings = (edit: { echo?: boolean; quietMs?: number }, done: string) =>
    act(() => plugin.request('relay.saveSettings', { botId: bot.id, ...edit }, { timeoutMs: 60000 }), done)
  return (
    <Card title="Behavior" description="For every channel of this relay.">
      <Stack gap="sm">
        <Switch
          label="Reply to voice notes with their transcript"
          checked={echo}
          disabled={disabled || envManaged.includes('RELAY_TRANSCRIPT_ECHO')}
          onChange={(on) => saveSettings({ echo: on }, on ? 'Transcripts are echoed.' : 'Transcripts are no longer echoed.')}
        />
        <Select
          label="Wait for more messages before sending them to the bot"
          value={String(quietMs)}
          options={waits.map((ms) => ({ value: String(ms), label: waitLabel(ms) }))}
          disabled={disabled || envManaged.includes('RELAY_DEBOUNCE_MS')}
          onChange={(v) => saveSettings({ quietMs: Number(v) }, 'Saved. The relay restarted its channels.')}
        />
        {envManaged.length > 0 && (
          <Text muted size="sm">
            Set by {envManaged.join(' and ')} on the relay's machine; change it there.
          </Text>
        )}
      </Stack>
    </Card>
  )
}

const MODES: { value: RelayMode; label: string; description: string }[] = [
  {
    value: 'service',
    label: 'At logon, as a service',
    description: 'Keeps receiving messages while Orca is closed.'
  },
  { value: 'orca', label: 'Inside Orca', description: 'Starts and stops with Orca.' }
]

function RelayStatus({ v }: { v: Linked }) {
  const relay = v.relay
  const { link, bot } = v
  const disabled = read(busy)
  const online = !!relay
  return (
    <Stack gap="xs">
      <Row justify="between" align="center">
        <Row gap="xs" align="center">
          <Badge tone={online ? 'success' : link.running ? 'danger' : 'warning'}>
            {online ? 'Relay running' : link.running ? 'Relay not answering' : 'Relay stopped'}
          </Badge>
          {relay && (
            <Text muted size="sm">
              v{relay.version}
            </Text>
          )}
        </Row>
        <Button variant="ghost" size="sm" icon="refresh" disabled={disabled} onPress={refresh}>
          Refresh
        </Button>
      </Row>
      {link.mode && (
        <Row gap="xs" align="center" wrap>
          <Text muted size="sm">
            {link.mode === 'service' ? 'Runs at logon as a service.' : 'Runs inside Orca.'}
          </Text>
          {online ? (
            <Button
              variant="ghost"
              size="sm"
              icon="stop"
              disabled={disabled}
              onPress={() => act(() => plugin.request('relay.stop', { botId: bot.id }, SLOW), 'Relay stopped.')}
            >
              Stop
            </Button>
          ) : (
            <Button
              variant="outline"
              size="sm"
              icon="play"
              disabled={disabled}
              onPress={() => act(() => plugin.request('relay.start', { botId: bot.id }, SLOW), 'Relay started.')}
            >
              Start
            </Button>
          )}
        </Row>
      )}
      {relay && (
        <KeyValue
          items={[
            {
              label: 'Webhook',
              value: !relay.webhook.configured
                ? 'Not set'
                : relay.webhook.lastDelivered === false
                  ? 'Last call failed'
                  : relay.settings.webhookSigned
                    ? 'Set, signed'
                    : 'Set'
            },
            { label: 'Waiting messages', value: String(relay.pending.buffered) }
          ]}
        />
      )}
      {relay?.webhook.lastAttempt && (
        <Text muted size="sm">
          Last webhook call <RelativeTime at={Date.parse(relay.webhook.lastAttempt)} />
        </Text>
      )}
    </Stack>
  )
}

/** The bot's webhook URL and signing secret: pasted once from the automation's card in Orca. */
function Webhook({ bot, relay }: { bot: Bot; relay: RelayInfo }) {
  const disabled = read(busy) || !relay.editable
  const fromEnv = relay.settings.envManaged.some((k) => k.startsWith('RELAY_WEBHOOK'))
  const url = read(webhookUrl).trim()
  const key = read(webhookKey).trim()
  return (
    <Collapsible
      title="Webhook"
      description={relay.webhook.configured ? 'Set. Paste again to replace it.' : 'Not set: messages cannot reach the bot yet.'}
      defaultOpen={!relay.webhook.configured}
    >
      <Stack gap="sm">
        <Text muted size="sm">
          In Orca, create the bot's webhook automation (see the setup guide), then copy its URL with Copy URL on the
          automation's card, and its signing secret under Checks.
        </Text>
        <Input
          label="Webhook URL"
          type="password"
          placeholder={relay.webhook.configured ? 'Saved' : 'https://...'}
          value={read(webhookUrl)}
          disabled={disabled || fromEnv}
          onChange={(v) => set(webhookUrl, v)}
        />
        <Input
          label="Signing secret"
          type="password"
          placeholder={relay.settings.webhookSigned ? 'Saved' : 'whsec_...'}
          value={read(webhookKey)}
          disabled={disabled || fromEnv}
          onChange={(v) => set(webhookKey, v)}
        />
        <Row>
          <Button
            variant="solid"
            tone="accent"
            disabled={disabled || fromEnv || (!url && !key)}
            onPress={() =>
              act(async () => {
                const next = await plugin.request(
                  'relay.saveSettings',
                  { botId: bot.id, ...(url ? { webhookUrl: url } : {}), ...(key ? { webhookSigningKey: key } : {}) },
                  SLOW
                )
                set(webhookUrl, '')
                set(webhookKey, '')
                return next
              }, 'Webhook saved.')
            }
          >
            Save webhook
          </Button>
        </Row>
        {fromEnv && (
          <Text muted size="sm">
            Set by RELAY_WEBHOOK_* variables on the relay's machine; change it there.
          </Text>
        )}
      </Stack>
    </Collapsible>
  )
}

function RemoteLink({ bot }: { bot: Bot }) {
  const disabled = read(busy)
  return (
    <Collapsible title="Relay on another machine" description="Link it by its URL and admin token.">
      <Stack gap="sm">
        <Input
          label="Relay URL"
          value={read(linkUrl)}
          placeholder={DEFAULT_URL}
          disabled={disabled}
          onChange={(v) => set(linkUrl, v)}
        />
        <Field
          label="Admin token"
          description="The relay's api.admin_token. Orca keeps it in its encrypted secrets; it is never shown again."
        >
          <Input
            label="Admin token"
            labelHidden
            type="password"
            value={read(linkToken)}
            disabled={disabled}
            onChange={(v) => set(linkToken, v)}
            onSubmit={() => linkRemote(bot)}
          />
        </Field>
        <Row>
          <Button variant="outline" icon="link" disabled={disabled} onPress={() => linkRemote(bot)}>
            Link relay
          </Button>
        </Row>
      </Stack>
    </Collapsible>
  )
}

function SetupView({ v }: { v: Unlinked }) {
  const { bot, setup } = v
  const disabled = read(busy)
  return (
    <Stack gap="md">
      <EmptyState
        icon="plug"
        title={`${bot.name} has no relay yet`}
        description="A relay brings this bot's Telegram and WhatsApp messages in and sends its answers out."
      />
      {setup.candidates.length > 0 && (
        <Card title="Relays on this computer" description="Running, and not serving a bot yet.">
          <List label="Relays on this computer">
            {setup.candidates.map((c) => (
              <ListItem
                key={c.url}
                title={c.botName}
                description={`${c.url} · v${c.version}`}
                icon="plug"
                disabled={disabled}
                onPress={() =>
                  act(() => plugin.request('relay.pair', { botId: bot.id, url: c.url }, SLOW), `Relay linked to ${bot.name}.`)
                }
              />
            ))}
          </List>
          <Text muted size="sm">
            Pick one to use it for {bot.name}; it then finds this bot by itself.
          </Text>
        </Card>
      )}
      <SetupCard bot={bot} setup={setup} />
      <RemoteLink bot={bot} />
    </Stack>
  )
}

function SetupCard({ bot, setup }: { bot: Bot; setup: Setup }) {
  const disabled = read(busy)
  if (!setup.binary || !setup.binaryVersion) {
    const update = !!setup.binary
    return (
      <Card
        title={update ? 'Update orca-relay' : 'Install orca-relay'}
        description={
          update ? `The installed orca-relay is too old for this panel. Release ${setup.version} from GitHub.` : `Release ${setup.version} from GitHub.`
        }
      >
        <Stack gap="sm">
          <Text muted size="sm">
            The plugin downloads the release for this computer, checks it against the SHA-256 GitHub records for it, and
            installs orca-relay and the WhatsApp connector in your user folder (on Windows also on your user PATH, so
            your bots get the relay tools after Orca restarts).
          </Text>
          <Row>
            <Button
              variant="solid"
              tone="accent"
              icon="download"
              disabled={disabled || !setup.canInstall}
              onPress={() =>
                act(() => plugin.request('relay.install', { botId: bot.id }, SLOW), update ? 'orca-relay updated.' : 'orca-relay installed.')
              }
            >
              {update ? 'Update relay' : 'Install relay'}
            </Button>
          </Row>
          {!setup.canInstall && (
            <Text tone="warning" size="sm">
              There is no release build for this computer: build orca-relay from source.
            </Text>
          )}
        </Stack>
      </Card>
    )
  }
  return (
    <Card title={`Set up a relay for ${bot.name}`} description="Its own settings, port and storage.">
      <Stack gap="sm">
        <RadioGroup
          label="How it runs"
          value={read(setupMode)}
          options={MODES.map((m) => ({ value: m.value, label: m.label, description: m.description }))}
          disabled={disabled}
          onChange={(v) => set(setupMode, v as RelayMode)}
        />
        <Row>
          <Button
            variant="solid"
            tone="accent"
            icon="play"
            disabled={disabled}
            onPress={() =>
              act(() => plugin.request('relay.create', { botId: bot.id, mode: read(setupMode) }, SLOW), 'Relay set up and running.')
            }
          >
            Set up relay
          </Button>
        </Row>
      </Stack>
    </Card>
  )
}

function Connection({ v }: { v: Linked }) {
  const { bot, link } = v
  const disabled = read(busy)
  return (
    <Collapsible title="Relay" description={link.url}>
      <Stack gap="sm">
        {link.mode && (
          <RadioGroup
            label="How it runs"
            value={link.mode}
            options={MODES.map((m) => ({ value: m.value, label: m.label, description: m.description }))}
            disabled={disabled}
            onChange={(mode) =>
              act(
                () => plugin.request('relay.setMode', { botId: bot.id, mode: mode as RelayMode }, SLOW),
                mode === 'service' ? 'The relay now runs at logon.' : 'The relay now runs inside Orca.'
              )
            }
          />
        )}
        {link.mode ? (
          <Text muted size="sm">
            This panel set this relay up for {bot.name}: stop it above, or change how it runs here.
          </Text>
        ) : (
          <Text muted size="sm">
            {link.kind === 'remote'
              ? 'Forgetting the relay removes its URL and admin token from Orca. The relay keeps running.'
              : `Unlinking keeps the relay running; it stops serving ${bot.name} until you link it again.`}
          </Text>
        )}
        {!link.mode && <Row>
          <Button
            variant="outline"
            tone="danger"
            size="sm"
            disabled={disabled}
            onPress={() => act(() => plugin.request('relay.unlink', { botId: bot.id }, SLOW), 'Relay unlinked.')}
          >
            {link.kind === 'remote' ? 'Forget relay' : 'Unlink relay'}
          </Button>
        </Row>}
      </Stack>
    </Collapsible>
  )
}

function LinkedView({ v }: { v: Linked }) {
  const { bot, relay } = v
  const adding = read(editing) === 'new'
  return (
    <Stack gap="md">
      <RelayStatus v={v} />
      {v.error && (
        <Callout tone="danger" icon="error">
          <Text>{v.error}</Text>
        </Callout>
      )}
      {relay && !relay.editable && (
        <Callout tone="neutral" icon="info">
          <Text>Read only: {relay.readOnly ?? 'the relay cannot change its settings'}.</Text>
        </Callout>
      )}
      {relay && <Webhook bot={bot} relay={relay} />}
      {relay && (
        <Stack gap="sm">
          <Text weight="semibold">Channels</Text>
          {relay.connectors.length === 0 && !adding && (
            <Text muted size="sm">
              No channel yet. Add Telegram or WhatsApp.
            </Text>
          )}
          {relay.connectors.map((c) => (
            <ConnectorCard key={c.id} bot={bot} relay={relay} c={c} />
          ))}
          {adding ? (
            <Card title="Add a channel">
              <ConnectorEditor bot={bot} connector={null} all={relay.connectors} />
            </Card>
          ) : (
            relay.editable && (
              <Row>
                <Button variant="outline" icon="add" disabled={read(busy)} onPress={() => startEdit(null, relay.connectors)}>
                  Add channel
                </Button>
              </Row>
            )
          )}
        </Stack>
      )}
      {relay && <Behavior bot={bot} relay={relay} />}
      <Connection v={v} />
    </Stack>
  )
}

export default function Panel() {
  const v = read(view)
  const note = read(feedback)
  if (v === null) return <Skeleton lines={4} label="Loading" />
  if (v.focus === 'none') {
    return (
      <EmptyState
        icon="bot"
        title="Select a bot"
        description="Pick a bot in the left sidebar to see the messenger channels its relay serves."
      />
    )
  }
  if (v.focus === 'unknown') {
    return <EmptyState icon="warning" title="No bot selected" description={v.reason} />
  }
  return (
    <Stack gap="md">
      <Text muted size="sm">
        {v.bot.name}
      </Text>
      {read(busy) && <Spinner label="Working" />}
      {note && (
        <Callout tone={note.tone} icon={note.tone === 'success' ? 'check' : 'error'}>
          <Text>{note.text}</Text>
        </Callout>
      )}
      {v.link === null ? <SetupView v={v} /> : <LinkedView v={v} />}
    </Stack>
  )
}
