/** @jsxImportSource preact */
// The Bots tab: one bot at a time, the one selected in Orca to begin with. Its webhook, where it
// answers and what it does with messages; setting a relay up for a bot that has none.
import { useEffect, useState } from 'preact/hooks'
import type { RelayInfo, SettingsEdit } from '../protocol'
import { partOf, type Linked, type Unlinked } from '../shown'
import { connectionsOf, health, keyOf, languageOptions, listed, maskedWebhookUrl, kindOf, nameOf, titleOf } from './logic'
import { InstallCard, KeepWebhook, MODES, relayTone, SettingsProblems } from './relay'
import type { SaveState } from './store'
import {
  Button, Card, Choices, Disclosure, Empty, ExternalLink, Field, Icon, IconButton, Mark, Note, Pill, SavedMark, SecretField, Segmented, Select, Spinner, Steps, Switch, TextInput, useStore
} from './ui'

const initial = (name: string) => name.slice(0, 1).toUpperCase()

export function BotsTab() {
  const s = useStore()
  const { bots } = s.state.view!
  const v = s.shown
  if (!bots.length) {
    return <Empty art={<Icon name="bot" size={30} />} title="No bot yet" text="Make a bot in Orca, then set it up here to connect it to WhatsApp and your other channels." />
  }
  const avatar = v?.bot.avatar
  return (
    <div class="stack-lg">
      <div class="bot-pick">
        {v ? (
          <div class={`avatar${avatar ? ' has-picture' : ''}`} aria-hidden="true">
            {avatar?.kind === 'image' ? <img src={avatar.src} alt="" /> : avatar?.kind === 'emoji' ? avatar.text : initial(v.bot.name)}
          </div>
        ) : null}
        <div class="grow">
          <Select label="Bot" value={v?.bot.id ?? ''} placeholder="Pick a bot" onChange={(id) => s.pickBot(id)}
            options={bots.map((b) => ({ value: b.id, label: b.name, detail: b.unlisted ? 'not in Orca' : undefined }))} />
        </div>
      </div>
      {!v ? <p class="muted small">No bot is selected in Orca. Pick one here, or in the left sidebar.</p> : v.link ? <BotPage v={v} /> : <SetupHome v={v} />}
    </div>
  )
}

function BotPage({ v }: { v: Linked }) {
  const s = useStore()
  const { row, relay } = v
  if (!row.relay) {
    const status = relayTone(row)
    return (
      <Empty art={<Icon name="power" size={28} />} title={`The relay is ${status.text}`} text={row.error ?? 'Its settings show here once it runs.'}>
        <Button icon="relay" onClick={() => s.openRelay(row.key)}>Go to Relay</Button>
      </Empty>
    )
  }
  const part = partOf(row, v.bot.id)
  const off = row.relay.problems.some((p) => p.off && p.section === 'bot' && p.id === v.bot.id)
  return (
    <>
      {v.bot.id && s.bot?.unlisted ? <Note tone="warn">Orca does not list {v.bot.name} on this computer.</Note> : null}
      <SettingsProblems row={row} only={{ section: 'bot', id: v.bot.id }} />
      {part?.held ? (
        <Note tone="warn">
          The relay crashed again and again, so it started without {v.bot.name}. Its messages wait. Turn the parts on one by one to find the one that breaks it.
          <div class="row note-action"><Button small icon="play" busy={`turnOn:${v.bot.id}`} onClick={() => s.turnOn(row.key, 'bots', v.bot.id)}>Turn on</Button></div>
        </Note>
      ) : !relay && !off ? <Note tone="danger">{v.bot.name} does not run{part?.problem ? `: ${part.problem}` : '.'}</Note> : null}
      {relay ? <Webhook v={v} relay={relay} /> : null}
      <AnswersOn v={v} />
      {relay ? <Messages key={v.bot.id} v={v} relay={relay} /> : null}
      {row.shared && row.link.mode ? (
        <Card title="Remove from relay" icon="trash">
          <div class="stack">
            {s.removalWaits ? <Note tone="warn">{s.removalWaits}</Note> : null}
            <p class="muted small">Takes {v.bot.name} out of the shared relay. Its connections and the other bots stay. You confirm first.</p>
            <div class="row">
              <Button icon="trash" variant="danger" disabled={!!s.removalWaits} onClick={() => s.askRemoveBot(v.bot.id)}>Remove {v.bot.name}…</Button>
            </div>
          </div>
        </Card>
      ) : null}
    </>
  )
}

/** Where the bot answers. Only links: a connection is changed on its own page. */
function AnswersOn({ v }: { v: Linked }) {
  const s = useStore()
  const { row, bot } = v
  const places = connectionsOf({ ...s.state.view!, relays: [row] }).flatMap((c) => {
    if (!c.routes) return [{ c, what: [] as string[] }]
    const groups = c.routes.filter((r) => r.bot === bot.id && !r.closed).map((r) => c.seenGroups?.find((g) => g.id === r.id)?.name ?? `Group ${r.id}`)
    const what = [...(c.bot === bot.id ? ['Private chats'] : []), ...groups]
    return what.length ? [{ c, what }] : []
  })
  return (
    <Card title="Answers on" icon="link">
      {places.length ? (
        <div class="list">
          {places.map(({ c, what }) => (
            <button key={keyOf(c)} type="button" class="list-row" onClick={() => s.openConnection(c)}>
              <Mark channel={kindOf(c)} icon={c.custom?.icon} size={20} />
              <span class="grow">
                <strong>{titleOf(c)}</strong>
                {what.length ? <span class="muted small">{what.join(', ')}</span> : null}
              </span>
              <Pill tone={health(c).tone}>{health(c).label}</Pill>
              <Icon name="chevron" size={14} class="muted" />
            </button>
          ))}
        </div>
      ) : (
        <div class="row between">
          <span class="muted small">Nowhere yet.</span>
          <Button small onClick={() => s.setTab('connections')}>Go to Connections</Button>
        </div>
      )}
    </Card>
  )
}

/** The confirmation before a bot leaves the shared relay, with exactly what goes and what stops. */
export function ConfirmRemoveBot() {
  const s = useStore()
  const id = s.state.confirmBot
  const row = s.shared
  if (!id || !row) return null
  const name = nameOf(s.state.view!.bots, id)
  const silent = connectionsOf({ ...s.state.view!, relays: [row] }).flatMap((c) => {
    const groups = (c.routes ?? []).filter((r) => r.bot === id).length
    const what = [...(c.bot === id ? ['private chats'] : []), ...(groups ? [groups === 1 ? '1 group' : `${groups} groups`] : [])]
    return what.length ? [`${titleOf(c)}${c.account ? ` (${c.account})` : ''}: ${what.join(' and ')}`] : []
  })
  return (
    <div class="modal-back" role="presentation">
      <div class="modal" role="alertdialog" aria-modal="true" aria-labelledby="remove-bot-title">
        <h2 id="remove-bot-title">
          <Icon name="trash" />
          Remove {name} from the relay?
        </h2>
        <p>This cannot be undone. It:</p>
        <ul class="list-plain">
          <li>deletes what the relay keeps for {name}: its settings, history, and messages still waiting;</li>
          <li>takes the orca-relay tool away from {name}.</li>
          {s.state.view!.moves?.some((m) => m.botId === id && m.state === 'moved') ? <li>deletes the settings of its old relay, so its move cannot be undone.</li> : null}
        </ul>
        {silent.length ? (
          <>
            <p>Nobody answers here until you pick another bot:</p>
            <ul class="list-plain">{silent.map((text) => <li key={text}>{text}</li>)}</ul>
          </>
        ) : null}
        <p class="muted small">The connections stay linked, and the other bots go on.</p>
        <KeepWebhook />
        {s.state.removeError ? <Note tone="danger">{s.state.removeError}</Note> : null}
        <div class="row end">
          <Button variant="ghost" disabled={!!s.state.busy} onClick={() => s.set({ confirmBot: null })}>Cancel</Button>
          <Button icon="trash" variant="danger" busy="removeBot" disabled={s.state.lookingUp && !s.state.keepWebhook} onClick={() => s.removeBot()}>Remove {name}</Button>
        </div>
      </div>
    </div>
  )
}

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
  // New bots go into the relay for several, which an older program does not know.
  const old = !!setup.updateAvailable && setup.canInstall
  const { shared } = s
  const ready = !!shared?.link.running || (!!setup.binary && !!setup.binaryVersion && !old)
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
          { done: ready, title: ready ? 'orca-relay installed' : setup.binary ? 'Update orca-relay' : 'Install orca-relay' },
          { done: false, title: shared ? 'Add it to the relay' : 'Set up the relay' },
          { done: false, title: 'Connect a channel' },
          { done: false, title: 'Connect the webhook (required)' }
        ]}
      />
      {shared?.link.running ? null : <InstallCard row={null} />}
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
      {shared && !shared.link.running ? (
        <Note tone="warn">
          The shared relay is {relayTone(shared).text}. Start it, then add {bot.name}.
          <div class="row note-action"><Button small icon="relay" onClick={() => s.openRelay(shared.key)}>Go to Relay</Button></div>
        </Note>
      ) : ready ? (
        <Card title={shared ? `Add ${bot.name} to the relay` : 'Set up the relay'} icon="sparkle">
          <div class="stack">
            {shared ? null : <Choices label="How the relay runs" options={MODES} value={s.state.setupMode} onChange={(m) => s.set({ setupMode: m })} />}
            <div class="row">
              <Button icon="play" variant="primary" busy="create" onClick={() => s.create()}>
                {shared ? `Add ${bot.name}` : 'Set up relay'}
              </Button>
            </div>
            <p class="muted small">
              {shared
                ? `${bot.name} joins the relay that already runs here${shared.bots.length ? `, next to ${listed(shared.bots.map((id) => nameOf(s.state.view!.bots, id)))}` : ''}. Nothing is restarted.`
                : 'One relay for all your bots: the next ones join it. You can switch how it runs later.'}
            </p>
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
              <Button icon="trash" variant="danger" busy="deleteWebhook" onClick={() => s.set({ confirmWebhook: boundId ? { bot: v.bot, hookId: boundId } : null })}>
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
          {canDelete ? <IconButton icon="trash" label="Delete webhook automation" onClick={() => s.set({ confirmWebhook: { bot: v.bot, hookId: hook.id! } })} /> : null}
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

export function ConfirmWebhookDelete() {
  const s = useStore()
  const asked = s.state.confirmWebhook
  if (!asked) return null
  const { bot } = asked
  const v = s.shown?.bot.id === bot.id ? s.shown : null
  const clear = !!v?.link && savedWebhookUnlisted(v, s.state.hooks.info)
  return (
    <div class="modal-back" role="presentation">
      <div class="modal" role="alertdialog" aria-modal="true" aria-labelledby="delete-hook-title">
        <h2 id="delete-hook-title">{clear ? `Clear ${bot.name}’s saved webhook?` : `Delete ${bot.name}’s webhook automation?`}</h2>
        <p>{clear ? 'The relay forgets the webhook URL and its signing secret.' : 'Orca deletes this automation and its run history.'} The relay keeps incoming messages until you set another webhook.</p>
        <div class="row end">
          <Button variant="ghost" disabled={!!s.state.busy} onClick={() => s.set({ confirmWebhook: null })}>Cancel</Button>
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

/** What this bot does with messages before they reach it. */
function Messages({ v, relay }: { v: Linked; relay: RelayInfo }) {
  const s = useStore()
  const { echo, quietMs, envManaged } = relay.settings
  const t = relay.transcription
  const locked = !relay.editable || !!s.state.busy
  const waits = WAITS.includes(quietMs) ? WAITS : [...WAITS, quietMs].sort((a, b) => a - b)
  const save = async (key: string, edit: Omit<SettingsEdit, 'botId'>) => {
    setSaved({ key, state: 'saving' })
    const ok = await s.saveSettings(key, edit, '')
    setSaved({ key, state: ok ? 'saved' : 'error' })
  }
  const [saved, setSaved] = useState<{ key: string; state: SaveState }>({ key: '', state: 'idle' })
  useEffect(() => {
    if (saved.state !== 'saved') return
    const timer = setTimeout(() => setSaved({ key: '', state: 'idle' }), 2500)
    return () => clearTimeout(timer)
  }, [saved])
  // Without the programs and a model nothing can be transcribed: those are the relay's.
  const missing = !!t && !(t.ffmpegFound && t.whisperFound && t.modelFound)
  return (
    <Card title="Messages" icon="settings" extra={<SavedMark state={saved.state} />}>
      <div class="stack">
        {t ? (
          <>
            <Switch label="Transcribe voice notes" checked={t.enabled === true || t.ready} disabled={locked || (missing && !t.enabled) || envManaged.includes('RELAY_TRANSCRIPTION_ENABLED')}
              onChange={(on) => void save('voice', { transcription: { enabled: on } })} />
            {missing ? (
              <Note tone={t.enabled ? 'warn' : 'info'}>
                {t.enabled ? 'Voice notes are not transcribed: ' : 'To transcribe voice notes, '}the relay needs its programs and a model.{' '}
                <button type="button" class="link-like" onClick={() => s.openRelay(v.row.key)}>
                  Set them up <Icon name="chevron" size={14} />
                </button>
              </Note>
            ) : (
              <Field label="Spoken language">
                <Select label="Spoken language" value={t.language} options={languageOptions(t.language)} disabled={locked || envManaged.includes('RELAY_WHISPER_LANG')}
                  onChange={(language) => void save('language', { transcription: { language } })} />
              </Field>
            )}
          </>
        ) : null}
        <Switch
          label="Reply to voice notes with their transcript"
          checked={echo}
          onChange={(on) => void save('echo', { echo: on })}
          disabled={locked || envManaged.includes('RELAY_TRANSCRIPT_ECHO')}
        />
        <Field label="Wait for more messages before sending them to the bot" hint="Messages sent in a row reach the bot as one. 8 s is the default.">
          <Segmented
            label="Wait time"
            options={waits.map((ms) => ({ value: String(ms), label: ms === 0 ? 'No wait' : `${ms / 1000} s` }))}
            value={String(quietMs)}
            onChange={(x) => void save('quiet', { quietMs: Number(x) })}
            disabled={locked || envManaged.includes('RELAY_DEBOUNCE_MS')}
          />
        </Field>
        {envManaged.length ? <Note tone="info">Set by {envManaged.join(' and ')} on the relay's machine: change it there.</Note> : null}
      </div>
    </Card>
  )
}
