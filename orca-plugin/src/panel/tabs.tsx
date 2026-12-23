/** @jsxImportSource preact */
// The panel's views: the header, the tab bar and one view per tab (Home, WhatsApp, Telegram,
// Custom, Service, Settings). They read the store's state and call its actions.
import type { Connector, GroupMode, LeftRelay, Preset, RelayInfo, RelayMode, RequestItem, SeenGroup } from '../protocol'
import { Groups, ConnectorHead, InviteCard, Locks, pending, People, Pairing, Problem, RemoveChannel, Requests } from './channel'
import { Custom } from './custom'
import { OptionalTranscription, Transcription } from './transcription'
import {
  ago,
  checklist,
  connectorsOn,
  groupsSupported,
  health,
  localBuild,
  maskedWebhookUrl,
  problemText,
  tabOf,
  titleOf,
  tabHealth,
  TABS,
  type Linked,
  type TabId,
  type Unlinked
} from './logic'
import {
  Button,
  Card,
  Choices,
  Disclosure,
  Dot,
  Empty,
  ErrorState,
  ExternalLink,
  Facts,
  Field,
  Icon,
  IconButton,
  Loading,
  Mark,
  Note,
  Pill,
  QrCode,
  SecretField,
  Segmented,
  Spinner,
  Steps,
  Switch,
  TextInput,
  useStore,
  Tag,
  type Badge,
  type Tone
} from './ui'

// --- Header and tabs --------------------------------------------------------------------------

function relayTone(v: Linked): { tone: Tone; text: string } {
  if (v.relay) return { tone: 'ok', text: 'running' }
  if (v.link.running && v.link.upgradeNeeded) return { tone: 'warn', text: 'update needed' }
  if (v.link.running) return { tone: 'bad', text: 'not answering' }
  // A relay the panel set up that is not running, and was not stopped by the owner, failed.
  if (v.link.mode && v.link.stopped === false) return { tone: 'bad', text: 'not starting' }
  return { tone: 'warn', text: 'stopped' }
}

const initial = (name: string) => name.slice(0, 1).toUpperCase()

function Header() {
  const s = useStore()
  const v = s.state.view
  if (v?.focus !== 'bot') return null
  const status = v.link ? relayTone(v) : { tone: 'off' as Tone, text: 'not set up' }
  const built = v.link ? localBuild(v.relay) : null
  return (
    <header class="top">
      <div class={`avatar${v.bot.avatar ? ' has-picture' : ''}`} aria-hidden="true">
        {v.bot.avatar?.kind === 'image' ? <img src={v.bot.avatar.src} alt="" /> : v.bot.avatar?.kind === 'emoji' ? v.bot.avatar.text : initial(v.bot.name)}
      </div>
      <div class="top-text">
        <div class="top-name">{v.bot.name}</div>
        <div class="top-sub">
          <Pill tone={status.tone}>Relay {status.text}</Pill>
          {v.link && v.relay ? <span class="muted small">v{v.relay.version}</span> : null}
          {built ? <span title={built.title} aria-label={built.title}><Pill tone="warn">Local build</Pill></span> : null}
        </div>
      </div>
      <IconButton icon="refresh" label="Refresh" onClick={() => s.refresh()} />
    </header>
  )
}

function TabIcon({ id }: { id: TabId }) {
  if (id === 'telegram' || id === 'whatsapp') return <Mark channel={id} size={18} />
  return <Icon name={id} size={18} />
}

/** The tab bar: an icon per tab, with a dot when a tab's channels or settings need a look. */
function TabBar() {
  const s = useStore()
  const v = s.state.view
  const relay = v?.focus === 'bot' && v.link ? v.relay : null
  const move = (e: KeyboardEvent, from: TabId) => {
    const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0
    if (!step) return
    e.preventDefault()
    const i = TABS.findIndex((t) => t.id === from)
    const next = TABS[(i + step + TABS.length) % TABS.length].id
    s.setTab(next)
    queueMicrotask(() => document.getElementById(`tab-${next}`)?.focus())
  }
  return (
    <nav class="tabs" role="tablist" aria-label="Relay sections">
      {TABS.map((t) => {
        const on = s.state.tab === t.id
        const hl = t.id === 'telegram' || t.id === 'whatsapp' || t.id === 'custom' ? tabHealth(relay, t.id) : null
        const flag = hl?.tone ?? (t.id === 'settings' && relay && !relay.webhook.configured ? 'warn' : t.id === 'service' && v?.left ? 'warn' : null)
        const waiting =
          t.id === 'telegram' || t.id === 'whatsapp' || t.id === 'custom' ? connectorsOn(relay, t.id).reduce((n, c) => n + pending(c).length, 0) : 0
        return (
          <button
            key={t.id}
            type="button"
            role="tab"
            id={`tab-${t.id}`}
            aria-selected={on ? 'true' : 'false'}
            aria-controls="tabpanel"
            tabIndex={on ? 0 : -1}
            class={`tab${on ? ' is-on' : ''}`}
            title={t.label}
            onClick={() => s.setTab(t.id)}
            onKeyDown={(e) => move(e, t.id)}
          >
            <span class="tab-icon">
              <TabIcon id={t.id} />
              {waiting > 0 ? <span class="tab-count">{waiting > 9 ? '9+' : waiting}</span> : flag ? <Dot tone={flag} /> : null}
            </span>
            <span class="tab-label">{t.label}</span>
          </button>
        )
      })}
    </nav>
  )
}

// --- Setting the relay up ---------------------------------------------------------------------

function InstallCard({ v }: { v: Unlinked | Linked }) {
  const s = useStore()
  const { setup } = v
  const missing = !setup.binary
  const update = (!!setup.binary && !setup.binaryVersion) || !!setup.updateAvailable
  // A linked relay is updated in its own card: here only for a program that is gone.
  if (v.link ? !v.link.programMissing : !missing && !update) return null
  return (
    <Card title={missing ? 'Install orca-relay' : 'Update orca-relay'} icon="download">
      <div class="stack">
        <p class="muted">
          {v.link ? `The program ${v.bot.name}’s relay runs is missing on this computer. ` : ''}
          {missing
            ? `One click downloads release ${setup.version} from GitHub, checks its SHA-256 and installs it for your user.`
            : `The plugin requires orca-relay v${setup.version} or newer${setup.binaryVersion ? ` (found v${setup.binaryVersion})` : ''}.`}
        </p>
        {setup.canInstall ? (
          <p class="muted small">
            Goes in <span class="mono" style={{ overflowWrap: 'anywhere' }}>{setup.own.folder}</span>
            {setup.own.path.includes('PATH') ? ', which is added to your user PATH.' : <> with a link at <span class="mono">{setup.own.path}</span>.</>}{' '}
            {v.link ? 'Relays that run now are not touched.' : 'The Service tab can remove it again.'}
          </p>
        ) : null}
        {setup.canInstall ? (
          <div class="row">
            <Button icon="download" variant="primary" busy="install" onClick={() => s.install(!missing)}>
              {missing ? 'Install orca-relay' : `Update to ${setup.version}`}
            </Button>
          </div>
        ) : (
          <Note tone="warn">
            No published orca-relay release works with this version of the plugin on this computer yet.{' '}
            <ExternalLink href="https://github.com/jonasbpa/orca-messenger-relay/releases">See the releases</ExternalLink>
          </Note>
        )}
      </div>
    </Card>
  )
}

function RelayUpgradeCard({ v }: { v: Linked }) {
  const s = useStore()
  const built = localBuild(v.relay)
  if (!v.link.upgradeNeeded && !v.link.canUpgrade && !built) return null
  const current = v.relay?.version
  return (
    <Card title="Update relay" icon="download" extra={built ? <span title={built.title}><Pill tone="warn">Local build</Pill></span> : undefined}>
      <div class="stack">
        {built ? (
          <Note tone="warn">
            <strong>Local build, not an official release.</strong>{' '}
            {v.link.canUpgrade
              ? 'To go back to the official release, use Check for update below; it installs the newest verified release even when its version number is the same.'
              : 'To go back to the official release, install it with the program that runs this relay.'}
            {built.path ? <div class="mono small" style={{ overflowWrap: 'anywhere', marginTop: '4px' }}>{built.path}</div> : null}
          </Note>
        ) : null}
        <p class="muted">
          {v.link.upgradeNeeded
            ? `${v.bot.name}’s relay${current ? ` (v${current})` : ''} needs a compatible build for this panel${v.relay?.transcription ? '.' : ', including transcription setup.'}`
            : `${v.bot.name}’s relay is running${current ? ` v${current}` : ''}.`}
        </p>
        {v.link.canUpgrade ? (
          <>
            <div class="row">
              <Button icon="download" busy="checkUpgrade" onClick={() => s.checkRelayUpgrade()}>Check for update</Button>
              <ExternalLink href="https://github.com/jonasbpa/orca-messenger-relay/releases">Relay releases</ExternalLink>
            </div>
            {s.canSelectLocalBuild ? (
              <Disclosure icon="terminal" title="Use a local build">
                <div class="stack">
                  <Field label="Executable path" hint="Choose or paste the absolute path to a trusted orca-relay executable on this computer.">
                    <div class="input-row">
                      <TextInput label="Executable path" value={s.state.localBuildPath} mono
                        onInput={(localBuildPath) => s.set({ localBuildPath })} onEnter={() => s.reviewLocalBuild()} />
                      <Button small busy="chooseLocalBuild" onClick={() => s.chooseLocalBuild()}>Choose…</Button>
                    </div>
                  </Field>
                  <div class="row">
                    <Button busy="reviewLocalBuild" disabled={!s.state.localBuildPath.trim()} onClick={() => s.reviewLocalBuild()}>
                      Review local build
                    </Button>
                  </div>
                </div>
              </Disclosure>
            ) : null}
          </>
        ) : (
          <p class="muted small">
            {v.link.kind === 'remote' ? 'Update and restart this relay on its host.'
              : v.link.mode === 'service' ? 'Update the executable used by this bot’s logon service, then restart that service.'
                : 'Update this relay with the installer or process manager that runs it, then restart its instance.'}{' '}
            <ExternalLink href="https://github.com/jonasbpa/orca-messenger-relay/releases">Find a compatible release</ExternalLink>
          </p>
        )}
      </div>
    </Card>
  )
}

function ConfirmRelayUpgrade() {
  const s = useStore()
  const offer = s.state.relayUpgrade
  const bot = s.bot
  if (!offer || !bot) return null
  return (
    <div class="modal-back" role="presentation">
      <div class="modal" role="alertdialog" aria-modal="true" aria-labelledby="upgrade-title">
        <h2 id="upgrade-title">Update {bot.name}’s relay?</h2>
        <p>Download verified v{offer.version}, then restart the relay that runs inside Orca for this bot. Messages may be delayed while it reconnects. Its settings and data are kept.</p>
        <div class="row end">
          <Button variant="ghost" onClick={() => s.set({ relayUpgrade: null })}>Cancel</Button>
          <Button variant="primary" icon="download" onClick={() => s.upgradeRelay()}>Update and restart</Button>
        </div>
      </div>
    </div>
  )
}

function ConfirmLocalRelayBuild() {
  const s = useStore()
  const offer = s.state.localBuild
  const bot = s.bot
  if (!offer || !bot) return null
  return (
    <div class="modal-back" role="presentation">
      <div class="modal" role="alertdialog" aria-modal="true" aria-labelledby="local-build-title">
        <h2 id="local-build-title">Use this build for {bot.name}?</h2>
        <p>Orca will verify and run a copy with your user’s access, then restart this bot’s relay. Its settings and data are kept.</p>
        <Facts items={[
          { label: 'Executable', value: <span class="mono" style={{ overflowWrap: 'anywhere' }}>{offer.path}</span> },
          { label: 'SHA-256', value: <span class="mono" style={{ overflowWrap: 'anywhere' }}>{offer.sha256}</span> }
        ]} />
        <label class="row">
          <input type="checkbox" checked={s.state.trustLocalBuild} onChange={(e) => s.set({ trustLocalBuild: e.currentTarget.checked })} />
          I trust this executable
        </label>
        <div class="row end">
          <Button variant="ghost" onClick={() => s.set({ localBuild: null, trustLocalBuild: false })}>Cancel</Button>
          <Button variant="primary" disabled={!s.state.trustLocalBuild} onClick={() => s.useLocalBuild()}>Run and restart</Button>
        </div>
      </div>
    </div>
  )
}

const MODES: { value: RelayMode; title: string; text: string; icon: string }[] = [
  { value: 'service', title: 'At logon', text: 'Runs as a service. Keeps receiving messages while Orca is closed.', icon: 'power' },
  { value: 'orca', title: 'Inside Orca', text: 'Starts and stops with Orca. Messages wait at WhatsApp meanwhile.', icon: 'bot' }
]

function RemoteLink() {
  const s = useStore()
  return (
    <Disclosure icon="link" title="Relay on another machine">
      <Field label="Relay URL" hint="https for another machine; http only for this one.">
        <TextInput value={s.state.remoteUrl} onInput={(x) => s.set({ remoteUrl: x })} label="Relay URL" placeholder="https://relay.example.com" mono />
      </Field>
      <SecretField
        label="Admin token"
        value={s.state.remoteToken}
        onInput={(x) => s.set({ remoteToken: x })}
        onEnter={() => s.linkRemote()}
        hint="The relay's api.admin_token. Orca keeps it encrypted; it is never shown again."
      />
      <div class="row">
        <Button icon="link" busy="remote" disabled={s.state.remoteToken.trim().length < 32} onClick={() => s.linkRemote()}>
          Link relay
        </Button>
      </div>
    </Disclosure>
  )
}

function SetupHome({ v }: { v: Unlinked }) {
  const s = useStore()
  const { bot, setup } = v
  const ready = !!setup.binary && !!setup.binaryVersion
  return (
    <div class="stack-lg">
      <Empty
        art={
          <div class="hero-marks">
            <Mark channel="whatsapp" size={34} />
            <Icon name="link" size={18} class="muted" />
            <div class="avatar avatar-lg">{initial(bot.name)}</div>
            <Icon name="link" size={18} class="muted" />
            <Mark channel="telegram" size={34} />
          </div>
        }
        title={`Connect ${bot.name} to your phone`}
        text="A relay brings WhatsApp and Telegram messages (and those of your own connectors) to this bot and sends its answers back."
      />
      <Steps
        steps={[
          { done: ready, title: setup.binary ? 'orca-relay installed' : 'Install orca-relay' },
          { done: false, title: 'Set up the relay' },
          { done: false, title: 'Connect a channel' },
          { done: false, title: 'Connect the webhook (required)' }
        ]}
      />
      <InstallCard v={v} />
      {setup.candidates.length > 0 ? (
        <Card title="Relays already running here" icon="relay">
          <div class="list">
            {setup.candidates.map((c) => (
              <button key={c.url} type="button" class="list-row" disabled={!!s.state.busy} onClick={() => void s.pair(c.url)}>
                <Icon name="relay" size={18} />
                <span class="grow">
                  <strong>{c.botName}</strong>
                  <span class="muted small">
                    {c.url} · v{c.version}
                  </span>
                </span>
                {s.state.busy === `pair:${c.url}` ? (
                  <Spinner />
                ) : (
                  <span class="link-like">
                    Use <Icon name="chevron" size={14} />
                  </span>
                )}
              </button>
            ))}
          </div>
        </Card>
      ) : null}
      {ready ? (
        <Card title={`Set up a relay for ${bot.name}`} icon="sparkle">
          <div class="stack">
            <Choices label="How the relay runs" options={MODES} value={s.state.setupMode} onChange={(m) => s.set({ setupMode: m })} />
            <div class="row">
              <Button icon="play" variant="primary" busy="create" onClick={() => s.create()}>
                Set up relay
              </Button>
            </div>
            <p class="muted small">Its own settings, port and storage. You can switch how it runs later.</p>
            <p class="muted small">
              {bot.name} gets a tool named orca-relay to answer with. Through it, {bot.name} can send files it received and files in the{' '}
              <span class="mono">outbox</span> folder of its home folder; add folders in relay.toml.
            </p>
          </div>
        </Card>
      ) : null}
      <RemoteLink />
    </div>
  )
}

function NeedRelay({ what }: { what: string }) {
  const s = useStore()
  return (
    <Empty art={<Icon name="relay" size={28} />} title="Set the relay up first" text={`${what} needs this bot's relay. Home sets it up in two clicks.`}>
      <Button icon="home" variant="primary" onClick={() => s.setTab('home')}>
        Go to Home
      </Button>
    </Empty>
  )
}

/** Where a relay the panel set up writes its log. */
function logHint(v: Linked): string {
  return v.link.mode === 'orca' ? 'Service tab, "logs" next to its relay.toml' : 'the logs folder next to its relay.toml'
}

function RelayDown({ v }: { v: Linked }) {
  if (v.link.programMissing && !v.link.running) return <InstallCard v={v} />
  if (v.link.upgradeNeeded) return <RelayUpgradeCard v={v} />
  const s = useStore()
  const down = relayTone(v)
  return (
    <Empty
      art={<Icon name="power" size={28} />}
      title={v.link.running ? 'The relay does not answer' : down.text === 'not starting' ? 'The relay does not start' : 'The relay is stopped'}
      text={v.error ?? (down.text === 'not starting' ? `Its log says why: ${logHint(v)}. Then press Start.` : 'Start it to see and change its channels.')}
    >
      {v.link.mode ? (
        <Button icon="play" variant="primary" busy="start" onClick={() => s.start()}>
          Start relay
        </Button>
      ) : (
        <Button icon="service" onClick={() => s.setTab('service')}>
          Service tab
        </Button>
      )}
    </Empty>
  )
}

// --- Home -------------------------------------------------------------------------------------

function Home({ v }: { v: Linked }) {
  const s = useStore()
  const relay = v.relay
  const list = checklist(v)
  const left = list.filter((x) => !x.done)
  const problems = (relay?.connectors ?? []).filter((c) => health(c).tone === 'bad')
  const starting = relay?.connectors.filter((c) => c.enabled && c.state === 'starting') ?? []
  const waitingForChannel = starting.length > 0 && !relay?.connectors.some((c) => c.enabled && c.state === 'connected')
  const down = relayTone(v)
  const summary: { tone: Tone; title: string; text: string } = !relay
    ? {
        tone: down.tone,
        title: `Relay ${down.text}`,
        text:
          v.error ??
          (down.text === 'not starting'
            ? `It should run but does not start. Its log: ${logHint(v)}. Fix what it says, then press Start.`
            : 'Messages wait at WhatsApp until it runs again.')
      }
    : problems.length
      ? {
          tone: 'bad',
          title: `${problems.length} channel${problems.length > 1 ? 's need' : ' needs'} attention`,
          text: problems.map((c) => `${titleOf(c)}: ${problemText(c)}`).join(' · ')
        }
      : waitingForChannel
        ? { tone: 'warn', title: 'Starting channels', text: starting.map(titleOf).join(', ') }
        : relay.webhook.lastDelivered === false
        ? { tone: 'bad', title: 'The last webhook call failed', text: 'Check the webhook URL and that its automation is on.' }
        : !relay.webhook.configured
          ? {
              tone: 'warn',
              title: `Messages are not reaching ${v.bot.name}`,
              text: `${relay.pending.buffered} waiting. The relay keeps them until the webhook is set: connect it below.`
            }
          : !hasChannel(relay)
            ? { tone: 'warn', title: 'No channel connected', text: `${v.bot.name} has no channel to hear from yet: connect one below.` }
            : left.length
          ? { tone: 'warn', title: `${left.length} step${left.length > 1 ? 's' : ''} left`, text: 'Finish the setup below and the bot can talk on your phone.' }
          : { tone: 'ok', title: 'All good', text: 'Messages reach the bot and its answers go out.' }
  const custom = connectorsOn(relay, 'custom')
  return (
    <div class="stack-lg">
      <div class={`hero hero-${summary.tone}`}>
        <div class="hero-icon">
          <Icon name={summary.tone === 'ok' ? 'shield' : 'alert'} size={22} />
        </div>
        <div class="grow">
          <h2>{summary.title}</h2>
          <p>{summary.text}</p>
        </div>
        {!relay && v.link.mode && !v.link.upgradeNeeded && !v.link.programMissing ? (
          <Button icon="play" variant="primary" busy="start" onClick={() => s.start()}>
            Start
          </Button>
        ) : null}
      </div>
      <InstallCard v={v} />
      <RelayUpgradeCard v={v} />
      {relay && !relay.webhook.configured && !waitingForChannel ? <FinishWebhook v={v} /> : null}
      {relay && !hasChannel(relay) ? <ConnectChannel /> : null}
      {relay ? <RequestsWaiting relay={relay} /> : null}
      {relay ? <OptionalTranscription v={v} /> : null}
      {relay && left.length && !waitingForChannel ? (
        <Card title="Setup" icon="check">
          <ul class="checklist">
            {list.map((x) => (
              <li key={x.id} class={x.done ? 'is-done' : ''}>
                <span class="check-box">{x.done ? <Icon name="check" size={12} /> : null}</span>
                <span class="grow">{x.label}</span>
                {x.done ? null : (
                  <button type="button" class="link-like" onClick={() => s.setTab(x.tab)}>
                    Set up <Icon name="chevron" size={14} />
                  </button>
                )}
              </li>
            ))}
          </ul>
        </Card>
      ) : null}
      {relay ? (
        <>
      <h4 class="section-title">Channels</h4>
      <div class="tiles">
        <Tile relay={relay} tab="whatsapp" name="WhatsApp" />
        <Tile relay={relay} tab="telegram" name="Telegram" />
        {custom.map((c) => (
          <button key={c.id} type="button" class="tile" onClick={() => s.setTab('custom')}>
            <Mark channel="custom" icon={c.custom?.icon} size={28} />
            <span class="tile-name">{titleOf(c)}</span>
            <span class="tile-state">
              <Dot tone={health(c).tone} />
              {health(c).label}
            </span>
            <span class="tile-sub muted">{c.channel}</span>
          </button>
        ))}
        {custom.length === 0 ? (
          <button type="button" class="tile is-empty" onClick={() => s.setTab('custom')}>
            <Mark channel="custom" size={28} />
            <span class="tile-name">Your own</span>
            <span class="tile-state muted">
              <Icon name="plus" size={12} />
              Add a connector
            </span>
          </button>
        ) : null}
      </div>
        </>
      ) : null}
      {relay ? (
        <Card title="Activity" icon="clock">
          <Facts
            items={[
              {
                label: 'Webhook',
                value: relay.webhook.configured
                  ? relay.webhook.lastDelivered === false
                    ? 'Last call failed'
                    : relay.settings.webhookSigned
                      ? 'Set, signed'
                      : 'Set, not signed'
                  : 'Not set',
                tone: relay.webhook.configured ? (relay.webhook.lastDelivered === false ? 'bad' : 'ok') : 'warn'
              },
              { label: 'Last call', value: relay.webhook.lastAttempt ? ago(Date.parse(relay.webhook.lastAttempt), s.state.now) : 'None yet' },
              { label: 'Waiting messages', value: String(relay.pending.buffered), tone: relay.pending.buffered > 0 ? 'warn' : undefined }
            ]}
          />
        </Card>
      ) : null}
    </div>
  )
}

/** A channel the bot can hear from: enabled, and connected (or still starting). */
function hasChannel(relay: RelayInfo): boolean {
  return relay.connectors.some((c) => c.enabled && (c.state === 'connected' || c.state === 'starting'))
}

/** The required step while the webhook is missing, first on Home. */
function FinishWebhook({ v }: { v: Linked }) {
  const s = useStore()
  return (
    <section class="card card-warn">
      <header class="card-head">
        <h3>
          <Icon name="webhook" />
          Finish setup: connect the webhook
        </h3>
        <Pill tone="warn">Required</Pill>
      </header>
      <div class="stack">
        <ol class="howto">
          <li>
            Copy the prompt and paste it into {v.bot.name}'s chat: it makes the webhook "Messenger inbox".
          </li>
          <li>
            Press <strong>Copy URL</strong> on that card in the chat, and paste it on the Settings tab.
          </li>
        </ol>
        <div class="row">
          <Button icon="copy" variant="primary" onClick={() => s.copyPrompt()}>
            Copy prompt
          </Button>
          <Button icon="settings" onClick={() => s.setTab('settings')}>
            Paste the URL
          </Button>
        </div>
      </div>
    </section>
  )
}

/** Home: requests waiting, per channel. */
function RequestsWaiting({ relay }: { relay: RelayInfo }) {
  const s = useStore()
  const rows = relay.connectors.map((c) => ({ c, n: pending(c).length })).filter((x) => x.n > 0)
  if (!rows.length) return null
  const total = rows.reduce((n, x) => n + x.n, 0)
  return (
    <section class="card card-warn">
      <header class="card-head">
        <h3>
          <Icon name="bell" />
          {total} {total === 1 ? 'request' : 'requests'} waiting
        </h3>
      </header>
      <div class="stack">
        <p class="muted small">People or groups wrote to the bot without being allowed. Nothing of it reached the bot.</p>
        <div class="row">
          {rows.map(({ c, n }) => (
            <Button key={c.id} small onClick={() => s.setTab(tabOf(c))}>
              {titleOf(c)}: {n}
            </Button>
          ))}
        </div>
      </div>
    </section>
  )
}

/** The required step while no channel is connected. */
function ConnectChannel() {
  const s = useStore()
  return (
    <section class="card card-warn">
      <header class="card-head">
        <h3>
          <Icon name="group" />
          Connect a channel
        </h3>
        <Pill tone="warn">Required</Pill>
      </header>
      <div class="row">
        <Button variant="primary" onClick={() => s.setTab('whatsapp')}>
          WhatsApp
        </Button>
        <Button onClick={() => s.setTab('telegram')}>Telegram</Button>
        <Button onClick={() => s.setTab('custom')}>Your own</Button>
      </div>
    </section>
  )
}

/** On a channel tab while the webhook is missing. */
function WebhookMissing({ v }: { v: Linked }) {
  const s = useStore()
  if (!v.relay || v.relay.webhook.configured) return null
  if (v.relay.connectors.some((c) => c.enabled && c.state === 'starting') &&
      !v.relay.connectors.some((c) => c.enabled && c.state === 'connected')) return null
  return (
    <Note tone="warn">
      Messages arrive but won't reach {v.bot.name} until the webhook is set.{' '}
      <button type="button" class="link-like" onClick={() => s.setTab('settings')}>
        Set it up <Icon name="chevron" size={14} />
      </button>
    </Note>
  )
}

function Tile({ relay, tab, name }: { relay: RelayInfo | null; tab: 'telegram' | 'whatsapp'; name: string }) {
  const s = useStore()
  const list = connectorsOn(relay, tab)
  const hl = tabHealth(relay, tab)
  const people = list.reduce((n, c) => n + c.allowed.length, 0)
  return (
    <button type="button" class={`tile${list.length ? '' : ' is-empty'}`} onClick={() => s.setTab(tab)}>
      <Mark channel={tab} size={28} />
      <span class="tile-name">{name}</span>
      {hl ? (
        <span class="tile-state">
          <Dot tone={hl.tone} />
          {hl.label}
        </span>
      ) : (
        <span class="tile-state muted">
          <Icon name="plus" size={12} />
          Connect
        </span>
      )}
      {list.length ? (
        <span class="tile-sub muted">
          <Icon name="group" size={12} />
          {people === 0 ? 'Nobody allowed' : `${people} allowed`}
        </span>
      ) : null}
    </button>
  )
}

// --- WhatsApp ---------------------------------------------------------------------------------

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

function WhatsApp({ v }: { v: Linked }) {
  const s = useStore()
  const relay = v.relay
  if (!relay) return <RelayDown v={v} />
  const list = connectorsOn(relay, 'whatsapp')
  if (list.length === 0) {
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
  return (
    <div class="stack-lg">
      <WebhookMissing v={v} />
      {list.map((c) => (
        <WhatsAppConnector key={c.id} relay={relay} c={c} />
      ))}
    </div>
  )
}

function WhatsAppConnector({ relay, c }: { relay: RelayInfo; c: Connector }) {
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
      <Requests c={c} locked={locked} />
      <People c={c} locked={locked} />
      <InviteCard c={c} locked={locked} />
      <Groups c={c} locked={locked} />
      {c.lastInbound ? <p class="muted small">Last message {ago(Date.parse(c.lastInbound), Date.now())}.</p> : null}
      <RemoveChannel c={c} locked={locked} />
    </div>
  )
}

// --- Telegram ---------------------------------------------------------------------------------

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

function Telegram({ v }: { v: Linked }) {
  const s = useStore()
  const relay = v.relay
  if (!relay) return <RelayDown v={v} />
  const list = connectorsOn(relay, 'telegram')
  if (list.length === 0) {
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
  return (
    <div class="stack-lg">
      <WebhookMissing v={v} />
      {list.map((c) => (
        <TelegramConnector key={c.id} relay={relay} c={c} />
      ))}
    </div>
  )
}

function TelegramConnector({ relay, c }: { relay: RelayInfo; c: Connector }) {
  const s = useStore()
  const locked = c.envManaged || !relay.editable
  const replacing = s.state.tgReplace === c.id
  const ok = s.state.tgCheck.status === 'ok' && s.state.tgCheck.for === c.id
  const reset = { tgReplace: null, tgToken: '', tgCheck: { status: 'idle' as const, text: '' } }
  return (
    <div class="stack-lg">
      <ConnectorHead relay={relay} c={c} kind="Built-in connector" />
      <Locks c={c} relay={relay} />
      <Problem c={c} />
      <Requests c={c} locked={locked} />
      <People c={c} locked={locked} />
      <InviteCard c={c} locked={locked} />
      <Groups c={c} locked={locked} />
      <Card title="Bot token" icon="key">
        {replacing ? (
          <div class="stack">
            <TokenField target={c.id} saved={c.secrets.token} onSubmit={() => ok && s.replaceToken(c)} />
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
              <Button small icon="key" onClick={() => s.set({ ...reset, tgReplace: c.id })}>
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

// --- Service ----------------------------------------------------------------------------------

function Service({ v }: { v: Linked | Unlinked }) {
  const s = useStore()
  if (!v.link) {
    return (
      <div class="stack-lg">
        <InstallCard v={v} />
        <Program v={v} />
        <NeedRelay what="Running the relay" />
        <LeftRelays />
      </div>
    )
  }
  const lv = v as Linked
  const { link, relay } = lv
  const status = relayTone(lv)
  return (
    <div class="stack-lg">
      <Card title="Relay" icon="service">
        <div class="stack">
          <div class="row between">
            <div class="big-status">
              <Dot tone={status.tone} />
              <strong>{status.text[0].toUpperCase() + status.text.slice(1)}</strong>
              {relay ? <span class="muted small">v{relay.version}</span> : null}
            </div>
            {link.mode ? (
              relay ? (
                <Button icon="stop" busy="stop" onClick={() => s.stop()}>
                  Stop
                </Button>
              ) : link.programMissing ? null : (
                <Button icon="play" variant="primary" busy="start" onClick={() => s.start()}>
                  Start
                </Button>
              )
            ) : null}
          </div>
          <Facts
            items={[
              { label: 'Address', value: <span class="mono">{link.url}</span> },
              { label: 'Found', value: link.kind === 'local' ? 'On this computer' : 'Linked by URL and token' },
              relay ? { label: 'Waiting messages', value: String(relay.pending.buffered) } : null
            ]}
          />
          {lv.error ? <Note tone="danger">{lv.error}</Note> : null}
        </div>
      </Card>
      <InstallCard v={lv} />
      <RelayUpgradeCard v={lv} />
      {link.mode ? (
        <Card title="How it runs" icon="power">
          <div class="stack">
            <Choices label="How the relay runs" options={MODES} value={link.mode} onChange={(m) => s.setMode(m)} busyPrefix="mode:" />
            <p class="muted small">Switching moves the same relay: same channels, same settings.</p>
            {link.serviceLeft ? (
              <>
                <Note tone="warn">
                  A switch did not finish, and this relay’s logon service may still be registered. It would start the relay at logon too.
                </Note>
                <div class="row">
                  <Button icon="trash" variant="danger" busy="leftService" onClick={() => s.removeLeftService()}>
                    Remove logon service
                  </Button>
                </div>
              </>
            ) : null}
            {link.serviceMissing ? (
              <>
                <Note tone="warn">This relay runs now, but it is not set up to start at your next logon.</Note>
                <div class="row">
                  <Button icon="power" variant="primary" busy="registerService" onClick={() => s.registerService()}>
                    Set up logon service
                  </Button>
                </div>
              </>
            ) : null}
          </div>
        </Card>
      ) : (
        <Card title="Link" icon="link">
          <div class="stack">
            <p class="muted small">
              {link.kind === 'remote'
                ? 'Forgetting the relay removes its URL and admin token from Orca. The relay keeps running.'
                : `This panel did not set this relay up. Unlinking keeps it running; it stops serving ${lv.bot.name}.`}
            </p>
            <div class="row">
              <Button icon="unlink" variant="danger" busy="unlink" onClick={() => s.unlink()}>
                {link.kind === 'remote' ? 'Forget relay' : 'Unlink relay'}
              </Button>
            </div>
          </div>
        </Card>
      )}
      <Program v={v} />
      {link.mode ? <RemoveRelayCard v={lv} /> : null}
      <LeftRelays />
    </div>
  )
}

/** The one place to remove the relay: a card like Unlink, with the same danger button. */
function RemoveRelayCard({ v }: { v: Linked }) {
  const s = useStore()
  return (
    <Card title="Remove relay" icon="trash">
      <div class="stack">
        <p class="muted small">Stops it and deletes its service, its settings and everything it keeps. You confirm first.</p>
        <div class="row">
          <Button icon="trash" variant="danger" onClick={() => s.askRemove()}>
            Remove relay from {v.bot.name}…
          </Button>
        </div>
      </div>
    </Card>
  )
}

/** The one confirmation before a relay goes, with exactly what goes. */
function ConfirmRemove() {
  const s = useStore()
  const v = s.state.view
  if (!s.state.confirmRemove || v?.focus !== 'bot' || !v.link?.mode) return null
  const name = v.bot.name
  return (
    <div class="modal-back" role="presentation">
      <div class="modal" role="alertdialog" aria-modal="true" aria-labelledby="remove-title">
        <h2 id="remove-title">
          <Icon name="trash" />
          Remove the relay from {name}?
        </h2>
        <p>This cannot be undone. It:</p>
        <ul class="list-plain">
          <li>stops the relay and removes its {v.link.mode === 'service' ? 'logon service (scheduled task)' : 'start with Orca'};</li>
          <li>deletes its settings: relay.toml with the Telegram token, allowlists, groups, the webhook URL and signing secret;</li>
          <li>deletes its data: the WhatsApp session (the phone must link again), history, and messages still waiting;</li>
          <li>takes the orca-relay tool away from {name} and forgets the relay in this plugin.</li>
        </ul>
        <label class="row">
          <input type="checkbox" checked={s.state.keepWebhook} disabled={!!s.state.busy}
            onChange={(e) => s.set({ keepWebhook: e.currentTarget.checked })} />
          Keep webhook
        </label>
        <p class="muted small">
          {s.state.removeHookId === undefined
            ? `If its webhook is one of ${name}’s in this Orca, removal also deletes that automation and its run history unless you keep it.`
            : 'Removal also deletes the bound webhook automation and its run history unless you keep it.'}
        </p>
        {s.state.removeError ? <Note tone="danger">{s.state.removeError}</Note> : null}
        <div class="row end">
          <Button variant="ghost" disabled={!!s.state.busy} onClick={() => s.set({ confirmRemove: false })}>
            Cancel
          </Button>
          <Button icon="trash" variant="danger" busy="removeRelay" onClick={() => s.removeRelay()}>
            Remove relay
          </Button>
        </div>
      </div>
    </div>
  )
}

/** Why a relay whose bot Orca does not have was not removed by itself. */
function whyLeft(l: LeftRelay): string {
  if (l.why === 'failed') return `${l.bot} is not in Orca any more, and removing its relay did not finish. ${l.error ?? ''}`
  if (l.why === 'waiting') {
    return `${l.bot} was deleted in Orca. Its relay was not removed by itself, because messages ${l.sends ? 'are' : 'may be'} waiting in it and stopping it sends them to its webhook.`
  }
  return `Orca does not list ${l.bot} as a bot of this computer. That list may be incomplete, or the bot may belong to another Orca profile, so its relay here was not removed by itself.`
}

/** The relays without a bot, on the Service tab and where no bot is selected. */
function LeftRelays() {
  const s = useStore()
  return (
    <>
      {(s.state.view?.left ?? []).map((l) => (
        <Card key={l.botId} title="Relay without a bot" icon="trash">
          <div class="stack">
            <Note tone={l.why === 'failed' ? 'danger' : 'warn'}>{whyLeft(l)}</Note>
            <div class="row">
              <Button icon="trash" variant="danger" onClick={() => s.askRemoveLeft(l.botId)}>
                Remove relay of {l.bot}…
              </Button>
            </div>
          </div>
        </Card>
      ))}
    </>
  )
}

function ConfirmRemoveLeft() {
  const s = useStore()
  const l = s.leftToRemove
  if (!l) return null
  return (
    <div class="modal-back" role="presentation">
      <div class="modal" role="alertdialog" aria-modal="true" aria-labelledby="remove-left-title">
        <h2 id="remove-left-title">
          <Icon name="trash" />
          Remove the relay of {l.bot}?
        </h2>
        <p>This cannot be undone. On this computer only, it:</p>
        <ul class="list-plain">
          <li>stops the relay and removes its {l.mode === 'service' ? 'logon service (scheduled task)' : 'start with Orca'};</li>
          <li>deletes its settings and its data, with the WhatsApp session and history{l.sends === undefined ? ', and messages still waiting' : ''}.</li>
        </ul>
        <p class="muted small">Nothing changes on other computers, and accounts and webhooks are left as they are: a copy of this bot there keeps working.</p>
        {l.why === 'unlisted' ? <Note tone="warn">If {l.bot} still exists on this computer, such as in another Orca profile, it loses this relay.</Note> : null}
        {l.sends === undefined ? null : (
          <Note tone="warn">
            {l.sends
              ? `${l.sends} ${l.sends === 1 ? 'message is' : 'messages are'} waiting. Stopping the relay still sends ${l.sends === 1 ? 'it' : 'them'} to its webhook.`
              : 'Stopping the relay still sends any message that waits then to its webhook.'}
          </Note>
        )}
        {s.state.removeError ? <Note tone="danger">{s.state.removeError}</Note> : null}
        <div class="row end">
          <Button variant="ghost" disabled={!!s.state.busy} onClick={() => s.set({ confirmLeft: null })}>
            Cancel
          </Button>
          <Button icon="trash" variant="danger" busy="removeLeft" onClick={() => s.removeLeft()}>
            Remove relay
          </Button>
        </div>
      </div>
    </div>
  )
}

function Program({ v }: { v: Linked | Unlinked }) {
  const s = useStore()
  const { setup } = v
  // Half removed, it still offers to finish.
  const removable = !v.link && setup.own.installed
  if (!setup.binary && !removable) return null
  return (
    <Card title="orca-relay program" icon="terminal">
      <Facts
        items={[
          {
            label: 'Installed',
            value: setup.binaryVersion ? `v${setup.binaryVersion}` : setup.binary ? 'too old' : 'partly removed',
            tone: setup.binaryVersion && !setup.updateAvailable ? 'ok' : 'warn'
          },
          { label: 'Panel version', value: `v${setup.version}` },
          { label: 'Path', value: <span class="mono small">{setup.binary ?? setup.own.folder}</span> }
        ]}
      />
      {removable ? (
        <div class="row" style={{ marginTop: '10px' }}>
          <Button icon="trash" variant="danger" busy="removeProgram" onClick={() => s.set({ confirmProgram: true })}>
            Remove orca-relay…
          </Button>
        </div>
      ) : null}
    </Card>
  )
}

function ConfirmProgram() {
  const s = useStore()
  const v = s.state.view
  if (!s.state.confirmProgram || v?.focus !== 'bot') return null
  const { own } = v.setup
  return (
    <div class="modal-back" role="presentation">
      <div class="modal" role="alertdialog" aria-modal="true" aria-labelledby="program-title">
        <h2 id="program-title">Remove orca-relay from this computer?</h2>
        <p>
          Deletes the programs in <span class="mono" style={{ overflowWrap: 'anywhere' }}>{own.folder}</span> and{' '}
          {own.path.includes('PATH') ? 'its entry in your user PATH' : <>the link <span class="mono">{own.path}</span></>}. An orca-relay you
          installed yourself stays. Remove the relays of all bots first.
        </p>
        <div class="row end">
          <Button variant="ghost" onClick={() => s.set({ confirmProgram: false })}>Cancel</Button>
          <Button icon="trash" variant="danger" onClick={() => s.removeProgram()}>Remove</Button>
        </div>
      </div>
    </div>
  )
}

// --- Settings ---------------------------------------------------------------------------------

function Settings({ v }: { v: Linked }) {
  const s = useStore()
  const relay = v.relay
  if (!relay) return <RelayDown v={v} />
  return (
    <div class="stack-lg">
      <Webhook v={v} relay={relay} />
      <Behavior relay={relay} />
      <RelayUpgradeCard v={v} />
      {relay.transcription ? <Transcription key={v.bot.id} v={v} t={relay.transcription} /> : null}
    </div>
  )
}

function StatusRow({ label, tone, text }: { label: string; tone: Tone; text: string }) {
  return (
    <div class="status-row">
      <span class="muted">{label}</span>
      <span>
        <Dot tone={tone} />
        {text}
      </span>
    </div>
  )
}

const SETUP_GUIDE = 'https://github.com/jonasbpa/orca-messenger-relay/blob/main/docs/orca-setup.md#3-create-the-bots-webhook-automation-in-orca'

/** One field of the webhook card: hidden, and taken as soon as it is pasted. */
function PasteBox({ label, value, note, placeholder, disabled, onInput, onSubmit }: {
  label: string
  value: string
  note: string | null
  placeholder: string
  disabled: boolean
  onInput: (text: string) => void
  onSubmit: (text: string) => void
}) {
  const s = useStore()
  return (
    <>
      <div class={`paste${s.state.busy === 'webhook' ? ' is-busy' : ''}${note ? ' has-error' : ''}`}>
        <Icon name="paste" size={18} />
        <TextInput
          value={value}
          onInput={onInput}
          label={label}
          type="password"
          placeholder={placeholder}
          onPaste={onSubmit}
          onEnter={() => onSubmit(value)}
          disabled={disabled || !!s.state.busy}
          mono
        />
        {s.state.busy === 'webhook' ? <Spinner /> : null}
      </div>
      {note ? (
        <div class="field-error" role="alert">
          <Icon name="alert" size={13} />
          {note}
        </div>
      ) : null}
    </>
  )
}

function Webhook({ v, relay }: { v: Linked; relay: RelayInfo }) {
  const s = useStore()
  const fromEnv = relay.settings.envManaged.some((k) => k.startsWith('RELAY_WEBHOOK'))
  const urlSet = relay.webhook.configured
  const failed = relay.webhook.lastDelivered === false
  const held = relay.pending.buffered
  const pendingUrl = s.state.pendingWebhookUrl
  const replacingUrl = urlSet && s.state.replaceUrl
  const hookName = shownWebhook(v, s.state.hooks.info?.hooks)?.automation ?? 'Messenger inbox'
  const test = urlSet && !pendingUrl ? (
    <div class="row">
      <Button icon="send" busy="test" onClick={() => s.sendTest()}>
        Send test message
      </Button>
      <span class="muted small">Starts a run of {v.bot.name}'s webhook automation in its Chat.</span>
    </div>
  ) : null
  return (
    <Card title="Webhook (required)" icon="webhook" extra={<Pill tone={urlSet ? (failed ? 'bad' : 'ok') : 'warn'}>{urlSet ? (failed ? 'Failing' : 'Connected') : 'Not set'}</Pill>}>
      <div class="stack">
        <p class="muted small">
          How messages reach {v.bot.name}: each one becomes a run of its own automation, from this computer or another one.
        </p>
        {!urlSet ? (
          <Note tone="warn">
            Messages do not reach {v.bot.name} until the webhook is set: the relay keeps them ({held} waiting now) and delivers them once it is.
          </Note>
        ) : null}
        {relay.webhook.credentialsRejected ? (
          <Note tone="warn">Webhook credentials rejected. {held} {held === 1 ? 'message' : 'messages'} waiting.</Note>
        ) : null}
        {fromEnv ? (
          <>
            <Note tone="info">Set by RELAY_WEBHOOK_* variables on the relay's machine: change it there.</Note>
            {test}
          </>
        ) : (
          <div class="stack">
            <WebhookAutomation v={v} />
            <Step n={2} done={urlSet && !pendingUrl && !replacingUrl} title="Webhook URL" />
            {pendingUrl ? (
              <div class="stack">
                <span class="muted small">{urlSet ? 'Replacement URL pending. The current webhook stays active.' : 'URL pending.'}</span>
                <div class="row">
                  <Button small variant="ghost" disabled={!!s.state.busy} onClick={() => s.closeWebhookFields()}>Cancel</Button>
                </div>
              </div>
            ) : urlSet && !replacingUrl ? (
              <div class="stack">
                <div class="saved-value">
                  <Icon name="check" size={14} class="ok-text" />
                  <span class="mono grow saved-text" title="Saved on the relay. Only the hook ID is shown.">{maskedWebhookUrl(relay.webhook.orcaHookId)}</span>
                  <Button small disabled={!relay.editable || !!s.state.busy} onClick={() => s.closeWebhookFields({ replaceUrl: true })}>
                    Replace
                  </Button>
                </div>
                {test}
              </div>
            ) : (
              <div class="stack">
                <p class="muted small">
                  Press <strong>Copy URL</strong> on the "{hookName}" card in {v.bot.name}'s chat (it shows there once {v.bot.name} makes the webhook), or
                  in Orca under <strong>Settings › Bots › {v.bot.name} › Webhooks</strong>, then paste it here.
                </p>
                <PasteBox
                  label="Webhook URL"
                  value={s.state.urlPaste}
                  note={s.state.urlNote}
                  placeholder={replacingUrl ? 'Paste the new URL' : 'Paste the URL'}
                  disabled={!relay.editable}
                  onInput={(x) => s.set({ urlPaste: x, urlNote: null })}
                  onSubmit={(x) => void s.pasteWebhookUrl(x)}
                />
                {replacingUrl ? (
                  <div class="row">
                    <Button small variant="ghost" onClick={() => s.closeWebhookFields()}>Cancel</Button>
                  </div>
                ) : null}
              </div>
            )}
            <Secret v={v} relay={relay} hookName={hookName} />
          </div>
        )}
      </div>
    </Card>
  )
}

function Step({ n, done, title }: { n: number; done: boolean; title: string }) {
  return (
    <div class="field-label">
      <span class={`step-num${done ? ' is-done' : ''}`}>{done ? <Icon name="check" size={12} /> : String(n)}</span>
      {title}
    </div>
  )
}

/** Step 1: the bot's webhook automation in Orca, made by the bot from the copied prompt. */
function WebhookAutomation({ v }: { v: Linked }) {
  const s = useStore()
  const { status, info } = s.state.hooks
  const boundId = v.relay?.webhook.orcaHookId
  const hook = shownWebhook(v, info?.hooks)
  const canClear = v.link.kind === 'local' && !!v.relay?.editable && !v.relay.settings.envManaged.some((key) => key.startsWith('RELAY_WEBHOOK'))
  const canDelete = canClear && !!hook?.deletable && hook.id === boundId
  const unlisted = savedWebhookUnlisted(v, info)
  return (
    <div class="stack">
      <Step n={1} done={!!hook} title="Webhook automation in Orca" />
      {status === 'ready' && unlisted ? (
        <>
          <Note tone="warn">The webhook this relay has saved is not among {v.bot.name}’s webhooks in Orca, so messages may not arrive.</Note>
          {canClear ? (
            <div class="row">
              <Button icon="trash" variant="danger" busy="deleteWebhook" onClick={() => s.set({ confirmWebhookId: boundId ?? null })}>
                Clear saved webhook…
              </Button>
            </div>
          ) : null}
        </>
      ) : null}
      {status !== 'ready' ? (
        <div class="field-hint">
          <Spinner small />
          Asking Orca...
        </div>
      ) : hook ? (
        <div class="hook">
          <Icon name="webhook" size={16} />
          <span class="grow">
            <strong>{hook.automation ?? 'Webhook'}</strong>
            <span class="muted small">{hook.state ?? 'In Orca'}</span>
          </span>
          <IconButton icon="refresh" label="Check again" onClick={() => s.loadWebhooks()} />
          {canDelete ? <IconButton icon="trash" label="Delete webhook automation" onClick={() => s.set({ confirmWebhookId: hook.id })} /> : null}
        </div>
      ) : (
        <div class="stack">
          <PromptSteps v={v} />
          {info?.available === false ? (
            <p class="muted small">
              Orca's command line did not answer{info.error ? ` (${info.error})` : ''}, so the panel cannot see the webhook; see{' '}
              <ExternalLink href={SETUP_GUIDE}>the setup guide</ExternalLink>.
            </p>
          ) : null}
        </div>
      )}
    </div>
  )
}

function shownWebhook(v: Linked, hooks: import('../protocol').WebhookHook[] | undefined) {
  const boundId = v.relay?.webhook.orcaHookId
  return hooks?.find((hook) => hook.id === boundId) ?? hooks?.find((hook) => hook.automation === 'Messenger inbox')
}

/** Orca listed the bot's webhooks, and the one the relay has saved is not there. */
function savedWebhookUnlisted(v: Linked, info: import('../protocol').WebhookInfo | null): boolean {
  const boundId = v.relay?.webhook.orcaHookId
  return !!boundId && !!info?.available && !info.hooks.some((hook) => hook.id === boundId)
}

function ConfirmWebhookDelete() {
  const s = useStore()
  if (!s.state.confirmWebhookId || !s.bot) return null
  const v = s.state.view
  const clear = v?.focus === 'bot' && !!v.link && savedWebhookUnlisted(v as Linked, s.state.hooks.info)
  return (
    <div class="modal-back" role="presentation">
      <div class="modal" role="alertdialog" aria-modal="true" aria-labelledby="delete-hook-title">
        <h2 id="delete-hook-title">{clear ? `Clear ${s.bot.name}’s saved webhook?` : `Delete ${s.bot.name}’s webhook automation?`}</h2>
        <p>{clear ? 'The relay forgets the webhook URL and its signing secret.' : 'Orca deletes this automation and its run history.'} The relay keeps incoming messages until you set another webhook.</p>
        <div class="row end">
          <Button variant="ghost" disabled={!!s.state.busy} onClick={() => s.set({ confirmWebhookId: null })}>Cancel</Button>
          <Button icon="trash" variant="danger" busy="deleteWebhook" onClick={() => s.deleteWebhook()}>{clear ? 'Clear webhook' : 'Delete webhook'}</Button>
        </div>
      </div>
    </div>
  )
}

/** The way to make the webhook: a prompt the owner pastes into the bot's chat (the plugin never
 *  makes an automation itself). */
function PromptSteps({ v }: { v: Linked }) {
  const s = useStore()
  const name = v.bot.name
  return (
    <div class="stack">
      <p class="muted small">
        Copy the prompt and paste it into {name}'s chat: {name} makes the webhook "Messenger inbox" there.
      </p>
      <div class="row">
        <Button icon="copy" variant="primary" onClick={() => s.copyPrompt()}>
          Copy prompt
        </Button>
        {s.state.asked ? <IconButton icon="refresh" label="Check again" onClick={() => s.loadWebhooks()} /> : null}
      </div>
    </div>
  )
}

/** Step 3: the signing secret Orca makes for the webhook, pasted here (optional). The panel
 *  never shows it back: it only says whether the relay has one. */
function Secret({ v, relay, hookName }: { v: Linked; relay: RelayInfo; hookName: string }) {
  const s = useStore()
  // A new URL has its own secret; the saved one belongs to the current webhook.
  const pending = !!s.state.pendingWebhookUrl
  const signed = relay.settings.webhookSigned && !pending && !(s.state.replaceUrl && s.state.secretPaste)
  const replacing = signed && s.state.replaceSecret
  const name = v.bot.name
  return (
    <div class="stack">
      <Step n={3} done={signed && !replacing} title="Signing secret (optional, recommended)" />
      {signed && !replacing ? (
        <div class="row">
          <span class="ok-text">
            <Icon name="check" size={14} />
            Secret set
          </span>
          <Button small disabled={!relay.editable || !!s.state.busy} onClick={() => s.closeWebhookFields({ replaceSecret: true })}>
            Replace
          </Button>
          <Button small variant="ghost" busy="secret" disabled={!relay.editable} onClick={() => s.removeSecret()}>
            Remove
          </Button>
        </div>
      ) : (
        <div class="stack">
          <ol class="howto muted small">
            <li>
              In {name}'s chat, on the <strong>Set up a webhook</strong> card of "{hookName}", open <strong>Key and signing secret</strong> and press{' '}
              <strong>{signed ? 'Change…' : 'Add…'}</strong> next to <strong>Signing secret</strong>. In <strong>Settings › Bots › {name} › Webhooks</strong>,
              choose <strong>{signed ? 'Change…' : 'Add signing secret…'}</strong> on "{hookName}".
            </li>
            <li>
              Choose <strong>Orca makes one</strong>, press <strong>Generate secret</strong>, then <strong>Copy secret</strong>.
            </li>
            <li>Paste it below so the relay can sign its calls to Orca.</li>
          </ol>
          <PasteBox
            label="Signing secret"
            value={s.state.secretPaste}
            note={s.state.secretNote}
            placeholder={replacing ? 'Paste the new signing secret (whsec_...)' : 'Paste the signing secret (whsec_...)'}
            disabled={!relay.editable}
            onInput={(x) => s.set({ secretPaste: x, secretNote: null })}
            onSubmit={(x) => void s.pasteSecret(x)}
          />
          {pending ? (
            <div class="row">
              <Button small variant="ghost" disabled={!!s.state.busy} onClick={() => s.activateWebhook('')}>Continue without a secret</Button>
            </div>
          ) : null}
          {replacing ? (
            <div class="row">
              <Button small variant="ghost" onClick={() => s.closeWebhookFields()}>
                Cancel
              </Button>
            </div>
          ) : null}
        </div>
      )}
    </div>
  )
}

const WAITS = [0, 3000, 8000, 15000, 30000]

function Behavior({ relay }: { relay: RelayInfo }) {
  const s = useStore()
  const { echo, quietMs, envManaged } = relay.settings
  const locked = !relay.editable
  const waits = WAITS.includes(quietMs) ? WAITS : [...WAITS, quietMs].sort((a, b) => a - b)
  return (
    <Card title="Behavior" icon="settings">
      <div class="stack">
        <Switch
          label="Reply to voice notes with their transcript"
          checked={echo}
          onChange={(on) => s.saveSettings('echo', { echo: on }, on ? 'Transcripts are echoed.' : 'Transcripts are no longer echoed.')}
          disabled={locked || envManaged.includes('RELAY_TRANSCRIPT_ECHO')}
        />
        <Field label="Wait for more messages before sending them to the bot" hint="Messages sent in a row reach the bot as one. 8 s is the default.">
          <Segmented
            label="Wait time"
            options={waits.map((ms) => ({ value: String(ms), label: ms === 0 ? 'No wait' : `${ms / 1000} s` }))}
            value={String(quietMs)}
            onChange={(x) => s.saveSettings('quiet', { quietMs: Number(x) }, 'Saved. The relay restarted its channels.')}
            disabled={locked || envManaged.includes('RELAY_DEBOUNCE_MS')}
          />
        </Field>
        {envManaged.length ? <Note tone="info">Set by {envManaged.join(' and ')} on the relay's machine: change it there.</Note> : null}
      </div>
    </Card>
  )
}

// --- The panel --------------------------------------------------------------------------------

function Toast() {
  const s = useStore()
  const t = s.state.toast
  if (!t) return null
  return (
    <div class={`toast toast-${t.tone}`} role={t.tone === 'danger' ? 'alert' : 'status'}>
      <Icon name={t.tone === 'success' ? 'check' : t.tone === 'danger' ? 'alert' : 'info'} />
      <span class="grow">{t.text}</span>
      <button type="button" class="icon-btn" aria-label="Dismiss" onClick={() => s.set({ toast: null })}>
        <Icon name="x" size={14} />
      </button>
    </div>
  )
}

function Body() {
  const s = useStore()
  const v = s.state.view
  if (v === null) return <Loading />
  if (v.focus !== 'bot') {
    return (
      <>
        {v.focus === 'none'
          ? <Empty art={<Icon name="bot" size={30} />} title="Select a bot" text="Pick a bot in the left sidebar to connect it to WhatsApp and your other channels." />
          : <ErrorState title="No bot selected" text={v.reason} onRetry={() => s.refresh()} />}
        {v.left ? <div class="body stack-lg"><LeftRelays /></div> : null}
      </>
    )
  }
  const tab = s.state.tab
  let content
  if (!v.link) {
    content = tab === 'home' ? <SetupHome v={v} /> : tab === 'service' ? <Service v={v} /> : <NeedRelay what={TABS.find((t) => t.id === tab)?.label ?? 'This'} />
  } else {
    const lv = v as Linked
    content =
      tab === 'home' ? (
        <Home v={lv} />
      ) : tab === 'whatsapp' ? (
        <WhatsApp v={lv} />
      ) : tab === 'telegram' ? (
        <Telegram v={lv} />
      ) : tab === 'custom' ? (
        <Custom v={lv} down={<RelayDown v={lv} />} missing={<WebhookMissing v={lv} />} />
      ) : tab === 'service' ? (
        <Service v={lv} />
      ) : (
        <Settings v={lv} />
      )
  }
  return (
    <>
      <TabBar />
      <div id="tabpanel" role="tabpanel" aria-labelledby={`tab-${tab}`} class="body">
        {content}
      </div>
    </>
  )
}

export function App() {
  return (
    <div class="app">
      <Toast />
      <div class="panel-scroll">
        <Header />
        <Body />
      </div>
      <ConfirmRemove />
      <ConfirmRemoveLeft />
      <ConfirmProgram />
      <ConfirmWebhookDelete />
      <ConfirmRelayUpgrade />
      <ConfirmLocalRelayBuild />
    </div>
  )
}
