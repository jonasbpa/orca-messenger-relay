/** @jsxImportSource preact */
// The Connections tab: every connection of every relay in one list, the page of each, and adding
// one. Who answers on a connection is set on its page.
import type { Preset, RelayRow, RelayShown } from '../protocol'
import { relayOfBot } from '../shown'
import { ConnectorHead, Groups, InviteCard, Locks, pending, People, Pairing, Problem, RemoveChannel, Requests, WhoAnswers } from './channel'
import { AddCustom, CustomConnector } from './custom'
import { ago, answeringBots, health, keyOf, kindOf, nameOf, titleOf, type Connection, type Kind } from './logic'
import { Back, InstallCard, relayTone, SettingsProblems } from './relay'
import { Button, Card, Choices, Dot, Empty, ExternalLink, Field, Icon, Mark, Note, Pill, SecretField, Select, Steps, useStore, type Badge } from './ui'

export function ConnectionsTab() {
  const s = useStore()
  const view = s.state.view!
  const open = s.state.open ? s.connections.find((c) => keyOf(c) === s.state.open) : undefined
  if (s.state.add) return <Add />
  if (open) return <ConnectionPage c={open} />
  if (!s.relays.length) {
    return (
      <Empty art={<Icon name="link" size={28} />} title="No connection yet"
        text={view.bots.length ? 'A relay brings WhatsApp and Telegram messages to a bot. Set one up for a bot first.' : 'Make a bot in Orca first.'}>
        {view.bots.length ? <Button icon="bot" variant="primary" onClick={() => s.setTab('bots')}>{s.bot ? `Set up ${s.bot.name}` : 'Go to Bots'}</Button> : null}
      </Empty>
    )
  }
  return (
    <div class="stack-lg">
      <Attention />
      <Card title="Connections" icon="link" extra={<Button icon="plus" small variant="primary" disabled={!s.relays.some((r) => r.relay?.editable)} onClick={() => s.startAdding('choose')}>Add</Button>}>
        {s.connections.length || s.offConnections.length ? (
          <div class="list">
            {s.connections.map((c) => <Row key={keyOf(c)} c={c} />)}
            {s.offConnections.map(({ row, id }) => (
              <button key={`${row.key}:${id}`} type="button" class="list-row" onClick={() => s.openRelay(row.key)}>
                <Icon name="alert" size={18} class="bad-text" />
                <span class="grow"><strong>{id}</strong><span class="muted small">Off: a mistake in its settings</span></span>
                <Icon name="chevron" size={14} class="muted" />
              </button>
            ))}
          </div>
        ) : (
          <p class="muted small">Nothing connected yet. Add WhatsApp, Telegram or a connector of your own.</p>
        )}
      </Card>
    </div>
  )
}

function Row({ c }: { c: Connection }) {
  const s = useStore()
  const view = s.state.view!
  const hl = health(c)
  const bots = answeringBots(c, s.row(c.relay)?.bots ?? []).map((id) => nameOf(view.bots, id))
  const waiting = pending(c).length
  const wrong = c.routes?.some((r) => r.closed) || s.row(c.relay)?.relay?.problems.some((p) => p.section === 'connection' && p.id === c.id)
  return (
    <button type="button" class="list-row conn-row" onClick={() => s.openConnection(c)}>
      <Mark channel={kindOf(c)} icon={c.custom?.icon} size={24} />
      <span class="grow">
        <strong>{titleOf(c)}</strong>
        <span class="muted small">{[account(c), bots.length ? bots.join(', ') : 'No bot'].filter(Boolean).join(' · ')}</span>
      </span>
      {waiting ? <span class="count count-warn" title={`${waiting} ${waiting === 1 ? 'request' : 'requests'} waiting`}>{waiting}</span> : null}
      {wrong ? <Icon name="alert" size={15} class="warn-text" label="Settings to correct" /> : null}
      <Pill tone={hl.tone}>{hl.label}</Pill>
      <Icon name="chevron" size={14} class="muted" />
    </button>
  )
}

/** The account as people write it. */
const account = ({ account, channel, preset }: Connection) =>
  !account ? null : channel === 'whatsapp' && /^\d+$/.test(account) ? `+${account}` : preset === 'telegram' ? `@${account.replace(/^@/, '')}` : account

/** What keeps messages from arriving, whichever bot is selected, each with the way there. */
function Attention() {
  const s = useStore()
  const { bots } = s.state.view!
  const down = s.relays.filter((r) => !r.relay)
  const mute = s.relays.flatMap((r) => (r.relay?.bots ?? []).filter((b) => b.running && !b.webhook?.configured))
  const failing = s.relays.flatMap((r) => (r.relay?.bots ?? []).filter((b) => b.running && b.webhook?.configured && b.webhook.lastDelivered === false))
  const stopped = s.relays.flatMap((r) => (r.relay?.bots ?? []).filter((b) => !b.running))
  const go = (label: string, to: () => void) => (
    <button type="button" class="link-like" onClick={to}>{label} <Icon name="chevron" size={14} /></button>
  )
  return (
    <>
      {down.map((r) => <Note key={r.key} tone="warn">{s.relayName(r, true)} is {relayTone(r).text}. {go('Relay', () => s.openRelay(r.key))}</Note>)}
      {stopped.map((b) => <Note key={b.id} tone="danger">{nameOf(bots, b.id)} does not run in the relay. {go('See why', () => s.openBot(b.id))}</Note>)}
      {mute.map((b) => (
        <Note key={b.id} tone="warn">
          Messages do not reach {nameOf(bots, b.id)} until its webhook is set{b.pending?.buffered ? ` (${b.pending.buffered} waiting)` : ''}. {go('Set it up', () => s.openBot(b.id))}
        </Note>
      ))}
      {failing.map((b) => <Note key={b.id} tone="danger">The last webhook call of {nameOf(bots, b.id)} failed. {go('Webhook', () => s.openBot(b.id))}</Note>)}
    </>
  )
}

function ConnectionPage({ c }: { c: Connection }) {
  const s = useStore()
  const row = s.row(c.relay)!
  const relay = row.relay!
  return (
    <div class="stack-lg">
      <Back label="All connections" onClick={() => s.set({ open: null })} />
      {c.held ? (
        <Note tone="warn">
          The relay crashed again and again, so it started without this connection. Turn the parts on one by one to find the one that breaks it.
          <div class="row note-action"><Button small icon="play" busy={`turnOn:${c.id}`} onClick={() => s.turnOn(row.key, 'connectors', c.id)}>Turn on</Button></div>
        </Note>
      ) : null}
      <SettingsProblems row={row} only={{ section: 'connection', id: c.id }} />
      {kindOf(c) === 'whatsapp' ? <WhatsAppConnector relay={relay} c={c} />
        : kindOf(c) === 'telegram' ? <TelegramConnector relay={relay} c={c} />
          : <CustomConnector relay={relay} c={c} local={row.link.kind === 'local'} />}
    </div>
  )
}

// --- Adding one -------------------------------------------------------------------------------

const KINDS: { kind: Kind; name: string; text: string }[] = [
  { kind: 'whatsapp', name: 'WhatsApp', text: 'As a linked device, like WhatsApp Web' },
  { kind: 'telegram', name: 'Telegram', text: 'With a bot token from @BotFather' },
  { kind: 'custom', name: 'Your own', text: 'Another messenger, with a connector of yours' }
]

function Add() {
  const s = useStore()
  const { bots, relays } = s.state.view!
  const { add } = s.state
  const target = s.target
  const bot = s.state.addBot ?? s.bot?.id ?? ''
  const shared = relays.some((r) => r.shared)
  return (
    <div class="stack-lg">
      <Back label={add === 'choose' ? 'All connections' : 'Other kinds'} onClick={() => s.startAdding(add === 'choose' ? null : 'choose')} />
      {bots.length > 1 ? (
        <Card title="Who answers" icon="bot">
          <Select label="Who answers" value={bot} placeholder="Pick a bot" onChange={(id) => { s.stopAdding(); s.set({ addBot: id }) }}
            options={[...bots.map((b) => ({ value: b.id, label: b.name, detail: relayOfBot(relays, b.id) ? undefined : 'no relay yet' })), ...(shared ? [{ value: '', label: 'No bot' }] : [])]} />
        </Card>
      ) : null}
      {!target ? (
        bot ? (
          <Note tone="info">
            {nameOf(bots, bot)} has no relay yet.{' '}
            <button type="button" class="link-like" onClick={() => s.openBot(bot)}>Set it up <Icon name="chevron" size={14} /></button>
          </Note>
        ) : null
      ) : !target.relay.relay ? (
        <Note tone="warn">
          {s.relayName(target.relay, true)} is {relayTone(target.relay).text}.{' '}
          <button type="button" class="link-like" onClick={() => s.openRelay(target.relay.key)}>Relay <Icon name="chevron" size={14} /></button>
        </Note>
      ) : add === 'choose' ? (
        <div class="list">
          {KINDS.map(({ kind, name, text }) => (
            <button key={kind} type="button" class="list-row" onClick={() => s.startAdding(kind)}>
              <Mark channel={kind} size={24} />
              <span class="grow"><strong>{name}</strong><span class="muted small">{text}</span></span>
              <Icon name="chevron" size={14} class="muted" />
            </button>
          ))}
        </div>
      ) : add === 'whatsapp' ? <AddWhatsApp relay={target.relay.relay} />
        : add === 'telegram' ? <AddTelegram relay={target.relay.relay} />
          : <AddCustom row={target.relay} />}
    </div>
  )
}

/** The badges each WhatsApp connector wears, in the choice and in its header. */
const WA_BADGES: Record<string, Badge[]> = {
  whatsmeow: [{ text: 'Recommended', tone: 'ok' }],
  'whatsapp-rust': [
    { text: 'Built in', tone: 'neutral' },
    { text: 'Experimental', tone: 'warn' }
  ]
}

const WA_PRESETS: { value: Preset; title: string; text: string; badges?: Badge[] }[] = [
  { value: 'whatsmeow', title: 'whatsmeow', text: 'A small separate program that comes with orca-relay. Takes part in groups.', badges: WA_BADGES.whatsmeow },
  { value: 'whatsapp-rust', title: 'whatsapp-rust', text: 'Inside orca-relay itself, no separate program. Takes part in groups. Experimental on Windows and macOS.', badges: WA_BADGES['whatsapp-rust'] }
]

function WhatsAppConnector({ relay, c }: { relay: RelayShown; c: Connection }) {
  const locked = c.envManaged || !relay.editable
  return (
    <div class="stack-lg">
      <ConnectorHead
        relay={relay}
        c={c}
        kind={c.preset === 'whatsmeow' ? 'whatsmeow connector' : 'whatsapp-rust connector'}
        badges={WA_BADGES[c.preset ?? '']}
      />
      <Locks c={c} relay={relay} />
      <Pairing c={c} steps={(byCode) => [
        'Open WhatsApp on the phone.',
        <><strong>Settings › Linked devices › Link a device</strong>{byCode ? ', then Link with phone number instead.' : '.'}</>,
        byCode ? 'Type the code above.' : 'Point the phone at this code. It renews by itself.'
      ]} />
      <Problem c={c} skip="pairing" />
      {c.state === 'loggedOut' ? (
        <Note tone="danger">The phone unlinked this device. Turn the channel off and on again to get a new QR code.</Note>
      ) : null}
      <WhoAnswers c={c} locked={locked} />
      <Requests c={c} locked={locked} />
      <People c={c} locked={locked} />
      <InviteCard c={c} locked={locked} />
      <Groups c={c} locked={locked} />
      {c.lastInbound ? <p class="muted small">Last message {ago(Date.parse(c.lastInbound), Date.now())}.</p> : null}
      <RemoveChannel c={c} locked={locked} />
    </div>
  )
}

function TokenField({ target, onSubmit, saved }: { target: string; onSubmit: () => void; saved?: boolean }) {
  const s = useStore()
  const check = s.state.tgCheck.for === target ? s.state.tgCheck : { status: 'idle' as const, text: '' }
  return (
    <SecretField
      label="Bot token"
      value={s.state.tgToken}
      saved={saved}
      onInput={(x) => {
        s.set({ tgToken: x })
        void s.checkTelegram(x, target)
      }}
      onEnter={onSubmit}
      placeholder="123456789:AA..."
      status={
        check.status === 'idle'
          ? null
          : { kind: check.status, text: check.status === 'ok' ? <>Telegram knows this bot: <strong>{check.text}</strong></> : check.text }
      }
      hint="Paste it: Telegram checks it at once. Kept only by the relay, never shown again."
    />
  )
}

function TelegramConnector({ relay, c }: { relay: RelayShown; c: Connection }) {
  const s = useStore()
  const locked = c.envManaged || !relay.editable
  const replacing = s.state.tgReplace === keyOf(c)
  const ok = s.state.tgCheck.status === 'ok' && s.state.tgCheck.for === keyOf(c)
  const reset = { tgReplace: null, tgToken: '', tgCheck: { status: 'idle' as const, text: '' } }
  return (
    <div class="stack-lg">
      <ConnectorHead relay={relay} c={c} kind="Built-in connector" />
      <Locks c={c} relay={relay} />
      <Problem c={c} />
      <WhoAnswers c={c} locked={locked} />
      <Requests c={c} locked={locked} />
      <People c={c} locked={locked} />
      <InviteCard c={c} locked={locked} />
      <Groups c={c} locked={locked} />
      <Card title="Bot token" icon="key">
        {replacing ? (
          <div class="stack">
            <TokenField target={keyOf(c)} saved={c.secrets.token} onSubmit={() => ok && s.replaceToken(c)} />
            <div class="row">
              <Button icon="check" variant="primary" busy={`token:${c.id}`} disabled={!ok} onClick={() => s.replaceToken(c)}>
                Replace token
              </Button>
              <Button variant="ghost" onClick={() => s.set(reset)}>
                Cancel
              </Button>
            </div>
          </div>
        ) : (
          <div class="row between">
            {c.secrets.token ? (
              <span class="ok-text">
                <Icon name="check" size={14} />
                Saved, hidden
              </span>
            ) : (
              <span class="bad-text">
                <Icon name="alert" size={14} />
                Missing
              </span>
            )}
            {locked ? null : (
              <Button small icon="key" onClick={() => s.set({ ...reset, tgReplace: keyOf(c) })}>
                {c.secrets.token ? 'Replace' : 'Add token'}
              </Button>
            )}
          </div>
        )}
      </Card>
      <RemoveChannel c={c} locked={locked} />
    </div>
  )
}

function AddWhatsApp({ relay }: { relay: RelayShown }) {
  const s = useStore()
  return (
    <div class="stack-lg">
      <Empty
        art={<Mark channel="whatsapp" size={44} />}
        title="Connect WhatsApp"
        text="The bot uses a WhatsApp account as a linked device, like WhatsApp Web. A spare number is best."
      />
      <Steps
        steps={[
          { done: false, title: 'Pick the connector and add it' },
          { done: false, title: 'Scan the QR code from the phone' },
          { done: false, title: 'Allow the numbers that may talk' }
        ]}
      />
      <Card title="Connector" icon="custom">
        <div class="stack">
          <Note tone="warn">
            <strong>Unofficial connection.</strong> Both connectors use WhatsApp's linked-device protocol without WhatsApp's
            approval. WhatsApp can restrict or ban the account. Use a secondary number you can afford to lose.
          </Note>
          <Choices label="WhatsApp connector" options={WA_PRESETS} value={s.state.waPreset} onChange={(p) => s.set({ waPreset: p })} />
          <div class="row">
            <Button icon="qr" variant="primary" busy="add:whatsapp" disabled={!relay.editable} onClick={() => s.addWhatsApp()}>
              Add WhatsApp
            </Button>
          </div>
        </div>
      </Card>
    </div>
  )
}

function AddTelegram({ relay }: { relay: RelayShown }) {
  const s = useStore()
  const ok = s.state.tgCheck.status === 'ok' && s.state.tgCheck.for === 'new'
  return (
    <div class="stack-lg">
      <Empty art={<Mark channel="telegram" size={44} />} title="Connect Telegram" text="The bot answers in Telegram chats with a bot token from @BotFather." />
      <Card>
        <div class="stack">
          <ol class="howto">
            <li>
              Open <ExternalLink href="https://t.me/BotFather">@BotFather</ExternalLink>, send <code>/newbot</code> and copy the token.
            </li>
            <li>Paste it below and press Connect.</li>
          </ol>
          <TokenField target="new" onSubmit={() => ok && s.addTelegram()} />
          <div class="row">
            <Button icon="link" variant="primary" busy="add:telegram" disabled={!ok || !relay.editable} onClick={() => s.addTelegram()}>
              Connect Telegram
            </Button>
          </div>
        </div>
      </Card>
    </div>
  )
}
