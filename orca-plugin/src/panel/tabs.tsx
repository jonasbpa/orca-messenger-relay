/** @jsxImportSource preact */
// The panel's views: the header, the tab bar and one view per tab (Home, WhatsApp, Telegram,
// Custom, Service, Settings). They read the store's state and call its actions.
import type { Connector, GroupMode, Preset, RelayInfo, RelayMode, RequestItem, SeenGroup } from '../protocol'
import { OptionalTranscription, Transcription } from './transcription'
import {
  ago,
  checklist,
  connectorsOn,
  dirty,
  groupsSupported,
  health,
  localBuild,
  maskedWebhookUrl,
  problemText,
  tabOf,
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
        const flag = hl?.tone ?? (t.id === 'settings' && relay && !relay.webhook.configured ? 'warn' : null)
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
  if (v.link) return null
  if (!missing && !update) return null
  return (
    <Card title={missing ? 'Install orca-relay' : 'Update orca-relay'} icon="download">
      <div class="stack">
        <p class="muted">
          {missing
            ? `One click downloads release ${setup.version} from GitHub, checks its SHA-256 and installs it for your user.`
            : `The plugin requires orca-relay v${setup.version} or newer${setup.binaryVersion ? ` (found v${setup.binaryVersion})` : ''}.`}
        </p>
        {setup.canInstall ? (
          <p class="muted small">
            Goes in <span class="mono" style={{ overflowWrap: 'anywhere' }}>{setup.own.folder}</span>
            {setup.own.path.includes('PATH') ? ', which is added to your user PATH.' : <> with a link at <span class="mono">{setup.own.path}</span>.</>}{' '}
            The Service tab can remove it again.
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
          text: problems.map((c) => `${c.id}: ${problemText(c)}`).join(' · ')
        }
      : waitingForChannel
        ? { tone: 'warn', title: 'Starting channels', text: starting.map((c) => c.id).join(', ') }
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
        {!relay && v.link.mode && !v.link.upgradeNeeded ? (
          <Button icon="play" variant="primary" busy="start" onClick={() => s.start()}>
            Start
          </Button>
        ) : null}
      </div>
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
            <Mark channel="custom" size={28} />
            <span class="tile-name">{c.id}</span>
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
              {c.id}: {n}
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
          <Icon name="users" />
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
          <Icon name="users" size={12} />
          {people === 0 ? 'Nobody allowed' : `${people} allowed`}
        </span>
      ) : null}
    </button>
  )
}

// --- A connector's settings -------------------------------------------------------------------

function ConnectorHead({ relay, c, title, kind, badges }: { relay: RelayInfo; c: Connector; title: string; kind: string; badges?: Badge[] }) {
  const s = useStore()
  const hl = health(c)
  const locked = c.envManaged || !relay.editable
  return (
    <div class="conn-head">
      <Mark channel={c.preset === 'telegram' ? 'telegram' : c.preset ? 'whatsapp' : 'custom'} size={36} />
      <div class="grow">
        <div class="conn-title">
          {title}
          {badges?.map((b) => <Tag key={b.text} {...b} />)}
        </div>
        <div class="muted small">{kind}</div>
      </div>
      <div class="conn-side">
        <Pill tone={hl.tone}>{hl.label}</Pill>
        <Switch label="On" checked={c.enabled} onChange={(on) => s.setEnabled(c, on)} disabled={locked} />
      </div>
    </div>
  )
}

function CopyId({ id, label, value = id }: { id: string; label: string; value?: string }) {
  const s = useStore()
  return (
    <button type="button" class="link-like id-copy mono" title={`Copy ${label} ${id}`} onClick={() => s.copy(id, label)}>
      {value}
    </button>
  )
}

function People({ c, locked }: { c: Connector; locked: boolean }) {
  const s = useStore()
  const d = s.draft(c)
  const telegram = c.channel === 'telegram'
  const whatsapp = c.channel === 'whatsapp'
  return (
    <Card title="Who can talk" icon="users" extra={d.allowed.length ? <span class="count">{d.allowed.length}</span> : null}>
      <div class="stack">
        {d.allowed.length === 0 ? (
          <Note tone="warn">
            {telegram
              ? 'Nobody yet: the bot ignores every message until you add someone. Message the bot on Telegram: it answers with your user ID.'
              : whatsapp
                ? 'Nobody yet: the bot ignores every message until you add the phone numbers that may talk to it.'
                : 'Nobody yet: add the IDs that may talk to the bot.'}
          </Note>
        ) : (
          <div class="list">
            {d.allowed.map((p) => {
              const who = c.contacts?.[p]
              const label = telegram ? 'User ID' : whatsapp ? 'Phone number' : 'ID'
              const shown = whatsapp ? `+${p}` : `ID ${p}`
              const handle = who?.username ? `@${who.username}` : null
              const title = [who?.name, whatsapp && who?.name ? shown : handle].filter(Boolean).join(' ')
              return (
                <div key={p} class="list-row person" title={`${label} ${p}`}>
                  <Icon name="users" size={16} />
                  <span class="grow">
                    {title ? <strong>{title}</strong> : null}
                    {telegram && title ? null : <CopyId id={p} label={label} value={whatsapp && !title ? shown : `ID ${p}`} />}
                    {title ? null : <span class="muted small">Name appears once they write.</span>}
                  </span>
                  {telegram && title ? <IconButton icon="copy" label={`Copy user ID ${p}`} onClick={() => s.copy(p, label)} /> : null}
                  {locked ? null : (
                    <button type="button" class="chip-x" aria-label={`Remove ${title || shown}`} title="Remove" disabled={!!s.state.busy} onClick={() => s.removePerson(c, p)}>
                      <Icon name="x" size={12} />
                    </button>
                  )}
                </div>
              )
            })}
          </div>
        )}
        {locked ? null : (
          <Field
            label={telegram ? 'Add by Telegram ID' : whatsapp ? 'Add a phone number' : 'Add someone'}
            hint={
              telegram
                ? 'Digits only. Several at once: separate them with commas.'
                : whatsapp
                  ? 'With the country code; spaces and dashes are fine. Several at once: separate them with commas.'
                  : 'The ID the connector uses for a sender.'
            }
            error={d.personError}
          >
            <div class="input-row">
              <TextInput
                value={d.personInput}
                onInput={(x) => s.edit(c, { personInput: x, personError: null })}
                label={telegram ? 'Telegram user ID' : whatsapp ? 'Phone number' : 'ID'}
                placeholder={telegram ? '123456789' : whatsapp ? '+1 555 010 0100' : 'ID'}
                onEnter={() => s.addPerson(c)}
                mono
              />
              <Button icon="plus" disabled={!d.personInput.trim()} onClick={() => s.addPerson(c)}>
                Add
              </Button>
            </div>
          </Field>
        )}
      </div>
    </Card>
  )
}

const GROUP_MODES: { value: GroupMode; label: string }[] = [
  { value: 'off', label: 'Off' },
  { value: 'mentions', label: 'When mentioned' },
  { value: 'all', label: 'Every message' }
]

function groupChoices(c: Connector, ticked: string[]): SeenGroup[] {
  const seen = c.seenGroups ?? []
  const missing = [...c.groups.allowed, ...ticked]
    .filter((id, i, all) => all.indexOf(id) === i && !seen.some((g) => g.id === id))
    .map((id) => ({ id, lastSeen: 0 }))
  return [...seen, ...missing]
}

/** Pending requests of a channel: who is waiting (not ignored, the bot still in the group). */
export function pending(c: Connector): RequestItem[] {
  return (c.requests ?? []).filter((r) => !r.ignored && !r.left)
}

function who(r: RequestItem): string {
  if (r.kind === 'group') return r.name ?? r.id
  return [r.name, r.username ? `@${r.username}` : null].filter(Boolean).join(' ') || r.id
}

/** People and groups that wrote to the bot without being allowed. Their text is untrusted:
 *  shown as plain text only. */
function Requests({ c, locked }: { c: Connector; locked: boolean }) {
  const s = useStore()
  const all = c.requests ?? []
  if (!c.strangersSupported && all.length === 0) return null
  const open = pending(c)
  const ignored = all.filter((r) => r.ignored)
  const left = all.filter((r) => r.left && !r.ignored)
  return (
    <Card title="Requests" icon="bell" extra={open.length ? <span class="count count-warn">{open.length}</span> : null}>
      <div class="stack">
        {open.length === 0 ? (
          <p class="muted small">Nobody is waiting. People who write to the bot without being allowed, and groups it is added to, show up here.</p>
        ) : (
          <div class="list">
            {open.map((r) => (
              <div key={`${r.kind}:${r.id}`} class="list-row request">
                <Icon name={r.kind === 'group' ? 'group' : 'users'} size={16} />
                <span class="grow">
                  <strong>{who(r)}</strong>
                  <span class="muted small mono">{r.id}</span>
                  {r.preview ? <span class="preview small" title="What they wrote (untrusted)">“{r.preview}”</span> : null}
                  <span class="muted small">
                    {r.count} {r.count === 1 ? 'message' : 'messages'} · first {ago(r.firstSeen, s.state.now)}
                  </span>
                </span>
                {locked ? null : (
                  <span class="row">
                    <Button icon="check" variant="primary" small busy={`allow:${r.id}`} onClick={() => s.allowRequest(c, r)}>
                      Allow
                    </Button>
                    <Button small busy={`mark:${r.id}`} onClick={() => s.markRequest(c, r, 'ignore')}>
                      Ignore
                    </Button>
                  </span>
                )}
              </div>
            ))}
          </div>
        )}
        {left.length ? (
          <p class="muted small">
            Left: {left.map(who).join(', ')} (auto-leave). To bring the bot back, allow the group and add the bot to it again.
          </p>
        ) : null}
        {ignored.length ? (
          <Disclosure icon="x" title={`Ignored (${ignored.length})`}>
            <div class="list">
              {ignored.map((r) => (
                <div key={`${r.kind}:${r.id}`} class="list-row request">
                  <Icon name={r.kind === 'group' ? 'group' : 'users'} size={16} />
                  <span class="grow">
                    <strong>{who(r)}</strong>
                    <span class="muted small mono">{r.id}</span>
                  </span>
                  <Button small busy={`mark:${r.id}`} onClick={() => s.markRequest(c, r, 'unignore')}>
                    Undo
                  </Button>
                </div>
              ))}
            </div>
          </Disclosure>
        ) : null}
      </div>
    </Card>
  )
}

/** One-time invites: a link (Telegram, or WhatsApp once the number is known) or a code to send. */
function InviteCard({ c, locked }: { c: Connector; locked: boolean }) {
  const s = useStore()
  if (!c.strangersSupported || locked) return null
  const made = s.state.invites[c.id]
  const open = c.invites ?? []
  const telegram = c.channel === 'telegram'
  const whatsapp = c.channel === 'whatsapp'
  const whatsappLink = whatsapp && /^\d+$/.test(c.account ?? '')
  return (
    <Card title="Invite someone" icon="link">
      <div class="stack">
        <p class="muted small">
          {telegram
            ? 'A one-time link: whoever opens it and presses Start may talk to the bot, and gets a short welcome.'
            : whatsappLink
              ? 'Open the link in WhatsApp and send the prefilled message to join.'
              : 'A one-time code: whoever sends it as their first message may talk to the bot, and gets a short welcome.'}{' '}
          It works once and expires in 24 hours.
        </p>
        {made ? (
          <div class="invite">
            {made.qr ? <QrCode size={made.qr.size} path={made.qr.path} label="Invite link QR code" /> : null}
            <div class="secret-out">
              <code class="mono">{made.link ?? made.code}</code>
              <Button icon="copy" small onClick={() => s.copy(made.link ?? made.code, made.link ? 'Invite link' : 'Invite code')}>
                Copy
              </Button>
            </div>
            {made.link || !whatsapp ? null : <p class="muted small">Ask them to send this code to the bot's WhatsApp number.</p>}
          </div>
        ) : null}
        <div class="row">
          <Button icon="plus" variant={made ? 'secondary' : 'primary'} busy={`invite:${c.id}`} onClick={() => s.makeInvite(c)}>
            {made ? 'Make another' : telegram || whatsappLink ? 'Make an invite link' : 'Make an invite code'}
          </Button>
        </div>
        {open.length ? (
          <div class="list">
            {open.map((i) => (
              <div key={i.id} class="list-row request">
                <Icon name="key" size={16} />
                <span class="grow">
                  <strong class="mono">…{i.hint}</strong>
                  <span class="muted small">expires {new Date(i.expires).toLocaleString()}</span>
                </span>
                <Button small variant="ghost" busy={`revoke:${i.id}`} onClick={() => s.revokeInvite(c, i.id)}>
                  Revoke
                </Button>
              </div>
            ))}
          </div>
        ) : null}
      </div>
    </Card>
  )
}

function Groups({ c, locked }: { c: Connector; locked: boolean }) {
  const s = useStore()
  const readsGroups = groupsSupported(c)
  if (!readsGroups && !c.leaveGroupsSupported) return null
  const d = s.draft(c)
  const telegram = c.channel === 'telegram'
  const off = readsGroups && d.groupMode === 'off'
  const choices = groupChoices(c, d.groups).filter((g) => !off || d.groups.includes(g.id))
  return (
    <Card title="Groups" icon="group">
      <div class="stack">
        {readsGroups ? (
          <Segmented label="When the bot reads groups" options={GROUP_MODES} value={d.groupMode} onChange={(m) => s.edit(c, { groupMode: m })} disabled={locked} />
        ) : null}
        {c.leaveGroupsSupported ? (
          <Switch
            label={`Leave groups you have not allowed after ${c.autoLeaveMinutes ?? 10} minutes`}
            checked={c.autoLeaveMinutes != null}
            onChange={(on) => s.setAutoLeave(c, on)}
            disabled={locked}
          />
        ) : null}
        {telegram ? (
          <Note tone="info">
            In @BotFather, <code>/setjoingroups</code> stops others from adding the bot to groups, and <code>/setprivacy</code> decides whether it sees
            every group message or only those meant for it.
          </Note>
        ) : null}
        {off && choices.length === 0 ? (
          <p class="muted small">The bot stays out of group chats.</p>
        ) : (
          <div class="stack">
            <p class="muted small">
              {!readsGroups ? 'Group messages stay in WhatsApp.' : off ? 'Group messages are off.' : d.groupMode === 'mentions'
                ? 'In the groups ticked below, the bot reads only messages that mention it or reply to it.'
                : 'In the groups ticked below, the bot reads every message.'}
            </p>
            {choices.length === 0 ? (
              <Note tone="info">Add the bot to a group and send a message there: the group shows up here to tick.</Note>
            ) : (
              <div class="list">
                {choices.map((g) => (
                  <div key={g.id} class="list-row check-row" title={`Group ID ${g.id}`}>
                    <label class="row">
                      <input
                        type="checkbox"
                        aria-label={g.name ?? `Group ID ${g.id}`}
                        checked={d.groups.includes(g.id)}
                        disabled={locked || !!s.state.busy}
                        onChange={(e) => s.toggleGroup(c, g.id, e.currentTarget.checked)}
                      />
                      <Icon name="group" size={16} />
                    </label>
                    <span class="grow">
                      {g.name ? <strong>{g.name}</strong> : null}
                      <CopyId id={g.id} label="Group ID" value={`ID ${g.id}`} />
                      {g.name ? null : <span class="muted small">Title appears after the bot sees a message.</span>}
                    </span>
                  </div>
                ))}
              </div>
            )}
            {locked || off ? null : (
              <Field label="Add a group by ID" error={d.groupError}>
                <div class="input-row">
                  <TextInput
                    value={d.groupInput}
                    onInput={(x) => s.edit(c, { groupInput: x, groupError: null })}
                    label="Group ID"
                    placeholder={telegram ? '-1001234567890' : '120363000000000000@g.us'}
                    onEnter={() => s.addGroup(c)}
                    mono
                  />
                  <Button icon="plus" disabled={!d.groupInput.trim()} onClick={() => s.addGroup(c)}>
                    Add
                  </Button>
                </div>
              </Field>
            )}
            {readsGroups ? <Switch label="Anyone in these groups may talk to the bot" checked={d.anyone} onChange={(on) => s.edit(c, { anyone: on })} disabled={locked} /> : null}
            {telegram && d.groupMode === 'all' ? <Note tone="info">To read every message, turn privacy mode off with /setprivacy in @BotFather.</Note> : null}
          </div>
        )}
      </div>
    </Card>
  )
}

function SaveBar({ c }: { c: Connector }) {
  const s = useStore()
  if (!dirty(c, s.state.drafts[c.id])) return null
  return (
    <div class="savebar" role="region" aria-label="Unsaved changes">
      <span class="grow">
        <Dot tone="warn" />
        Unsaved changes
      </span>
      <Button variant="ghost" small onClick={() => s.discard(c)}>
        Discard
      </Button>
      <Button icon="check" variant="primary" small busy={`save:${c.id}`} onClick={() => s.saveDraft(c)}>
        Save
      </Button>
    </div>
  )
}

function RemoveChannel({ c, locked }: { c: Connector; locked: boolean }) {
  const s = useStore()
  if (locked) return null
  return (
    <Disclosure icon="trash" title={`Remove ${c.id}`}>
      <p class="muted small">
        {c.channel === 'whatsapp'
          ? 'The channel leaves the relay. Its WhatsApp session stays on disk, so adding it again may not need a new QR code.'
          : 'The channel leaves the relay; you can add it again later.'}
      </p>
      <div class="row">
        <Button icon="trash" variant="danger" busy={`remove:${c.id}`} onClick={() => s.remove(c)}>
          Remove {c.id}
        </Button>
      </div>
    </Disclosure>
  )
}

function Locks({ c, relay }: { c: Connector; relay: RelayInfo }) {
  if (c.envManaged) return <Note tone="info">Set by RELAY_* variables on the relay's machine: change it there.</Note>
  if (!relay.editable) return <Note tone="info">Read only: {relay.readOnly ?? 'the relay cannot change its settings'}.</Note>
  return null
}

const Problem = ({ c, skip }: { c: Connector; skip?: string }) =>
  c.enabled && c.detail && c.state !== 'connected' && c.state !== skip ? <Note tone="danger">{problemText(c)}</Note> : null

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

function Pairing({ c }: { c: Connector }) {
  const s = useStore()
  if (!c.enabled || c.state !== 'pairing') return null
  const p = s.state.pairing[c.id]
  const byCode = p?.kind === 'code'
  return (
    <Card title="Link the phone" icon="qr">
      <div class="pair">
        {p?.qr ? (
          <QrCode size={p.qr.size} path={p.qr.path} label="WhatsApp pairing QR code" />
        ) : byCode && p.value ? (
          <div class="pair-code mono" aria-label="Pairing code">
            {p.value}
          </div>
        ) : (
          <div class="qr qr-wait">
            <Spinner />
            <span class="muted small">Waiting for the code...</span>
          </div>
        )}
        <ol class="howto">
          <li>Open WhatsApp on the phone.</li>
          <li>
            <strong>Settings › Linked devices › Link a device</strong>
            {byCode ? ', then Link with phone number instead.' : '.'}
          </li>
          <li>{byCode ? 'Type the code above.' : 'Point the phone at this code. It renews by itself.'}</li>
        </ol>
      </div>
    </Card>
  )
}

function WhatsAppConnector({ relay, c }: { relay: RelayInfo; c: Connector }) {
  const locked = c.envManaged || !relay.editable
  return (
    <div class="stack-lg">
      <ConnectorHead
        relay={relay}
        c={c}
        title="WhatsApp"
        kind={c.preset === 'whatsmeow' ? 'whatsmeow connector' : 'whatsapp-rust connector'}
        badges={WA_BADGES[c.preset ?? '']}
      />
      <Locks c={c} relay={relay} />
      <Pairing c={c} />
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
      <SaveBar c={c} />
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
      <ConnectorHead relay={relay} c={c} title="Telegram" kind="Built-in connector" />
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
      <SaveBar c={c} />
    </div>
  )
}

// --- Custom connectors ------------------------------------------------------------------------

function Custom({ v }: { v: Linked }) {
  const s = useStore()
  const relay = v.relay
  if (!relay) return <RelayDown v={v} />
  const list = connectorsOn(relay, 'custom')
  const f = s.state.custom
  const local = v.link.kind === 'local'
  const setF = (patch: Partial<typeof f>) => s.set({ custom: { ...f, error: null, ...patch } })
  const open = (
    <Button icon="plus" variant={list.length ? 'secondary' : 'primary'} disabled={!relay.editable} onClick={() => setF({ open: true })}>
      Add a connector
    </Button>
  )
  return (
    <div class="stack-lg">
      {list.length === 0 && !f.open ? (
        <Empty
          art={<Mark channel="custom" size={44} />}
          title="Your own connectors"
          text="Bring another messenger (Signal, Matrix, Slack...) with a connector program of your own. It speaks the orca-relay connector protocol on stdin and stdout."
        >
          {local ? open : null}
        </Empty>
      ) : null}
      {list.length ? <WebhookMissing v={v} /> : null}
      {list.map((c) => (
        <CustomConnector key={c.id} relay={relay} c={c} />
      ))}
      {!local ? (
        <Note tone="info">Connectors of your own are added on the relay's machine: a relay on another machine never runs a program it is sent.</Note>
      ) : f.open ? (
        <Card title="Add a connector" icon="plus">
          <div class="stack">
            <div class="grid2">
              <Field label="ID" hint="Names it in relay.toml.">
                <TextInput value={f.id} onInput={(x) => setF({ id: x })} label="Connector ID" placeholder="signal" mono />
              </Field>
              <Field label="Channel" hint="What bots name in replies.">
                <TextInput value={f.channel} onInput={(x) => setF({ channel: x })} label="Channel" placeholder="signal" mono />
              </Field>
            </div>
            <Field label="Command" hint="The program and its arguments. Quote a path with spaces.">
              <TextInput value={f.command} onInput={(x) => setF({ command: x })} label="Command" placeholder="node C:\bridges\signal\main.js" mono />
            </Field>
            <Field label="Who may talk" hint="Optional now: one ID per line, or later on this tab.">
              <textarea class="input mono" rows={2} aria-label="Who may talk" value={f.allowed} onInput={(e) => setF({ allowed: e.currentTarget.value })} />
            </Field>
            {f.error ? <Note tone="danger">{f.error}</Note> : null}
            <div class="row">
              <Button icon="plus" variant="primary" busy="add:custom" onClick={() => s.addCustom()}>
                Add connector
              </Button>
              <Button variant="ghost" onClick={() => setF({ open: false })}>
                Cancel
              </Button>
            </div>
            <p class="muted small">
              Test it first with <code>orca-relay conformance -- &lt;command&gt;</code>.
            </p>
          </div>
        </Card>
      ) : list.length ? (
        <div class="row">{open}</div>
      ) : null}
    </div>
  )
}

function CustomConnector({ relay, c }: { relay: RelayInfo; c: Connector }) {
  const locked = c.envManaged || !relay.editable
  return (
    <div class="stack-lg">
      <ConnectorHead relay={relay} c={c} title={c.id} kind={`${c.kind} connector · channel ${c.channel}`} />
      <Locks c={c} relay={relay} />
      <Problem c={c} />
      <Requests c={c} locked={locked} />
      <People c={c} locked={locked} />
      <InviteCard c={c} locked={locked} />
      <Groups c={c} locked={locked} />
      <RemoveChannel c={c} locked={locked} />
      <SaveBar c={c} />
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
              ) : (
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
      <RelayUpgradeCard v={lv} />
      {link.mode ? (
        <Card title="How it runs" icon="power">
          <div class="stack">
            <Choices label="How the relay runs" options={MODES} value={link.mode} onChange={(m) => s.setMode(m)} busyPrefix="mode:" />
            <p class="muted small">Switching moves the same relay: same channels, same settings.</p>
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
            ? 'Start this bot’s relay to verify its webhook, or select Keep webhook.'
            : 'Removal also deletes the bound webhook automation and its run history unless you keep it.'}
        </p>
        <div class="row end">
          <Button variant="ghost" disabled={!!s.state.busy} onClick={() => s.set({ confirmRemove: false })}>
            Cancel
          </Button>
          <Button icon="trash" variant="danger" busy="removeRelay"
            disabled={!s.state.keepWebhook && s.state.removeHookId === undefined} onClick={() => s.removeRelay()}>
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
  if (!setup.binary) return null
  return (
    <Card title="orca-relay program" icon="terminal">
      <Facts
        items={[
          {
            label: 'Installed',
            value: setup.binaryVersion ? `v${setup.binaryVersion}` : 'too old',
            tone: setup.binaryVersion && !setup.updateAvailable ? 'ok' : 'warn'
          },
          { label: 'Panel version', value: `v${setup.version}` },
          { label: 'Path', value: <span class="mono small">{setup.binary}</span> }
        ]}
      />
      {!v.link && setup.own.installed ? (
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
  const canDelete = !!hook?.deletable && hook.id === boundId && v.link.kind === 'local' && v.relay?.editable &&
    !v.relay.settings.envManaged.some((key) => key.startsWith('RELAY_WEBHOOK'))
  return (
    <div class="stack">
      <Step n={1} done={!!hook} title="Webhook automation in Orca" />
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

function ConfirmWebhookDelete() {
  const s = useStore()
  if (!s.state.confirmWebhookId || !s.bot) return null
  return (
    <div class="modal-back" role="presentation">
      <div class="modal" role="alertdialog" aria-modal="true" aria-labelledby="delete-hook-title">
        <h2 id="delete-hook-title">Delete {s.bot.name}’s webhook automation?</h2>
        <p>Orca deletes this automation and its run history. The relay keeps incoming messages until you set another webhook.</p>
        <div class="row end">
          <Button variant="ghost" disabled={!!s.state.busy} onClick={() => s.set({ confirmWebhookId: null })}>Cancel</Button>
          <Button icon="trash" variant="danger" busy="deleteWebhook" onClick={() => s.deleteWebhook()}>Delete webhook</Button>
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
  if (v.focus === 'none') return <Empty art={<Icon name="bot" size={30} />} title="Select a bot" text="Pick a bot in the left sidebar to connect it to WhatsApp and your other channels." />
  if (v.focus === 'unknown') return <ErrorState title="No bot selected" text={v.reason} onRetry={() => s.refresh()} />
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
        <Custom v={lv} />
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
      <ConfirmProgram />
      <ConfirmWebhookDelete />
      <ConfirmRelayUpgrade />
      <ConfirmLocalRelayBuild />
    </div>
  )
}
