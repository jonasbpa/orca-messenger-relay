/** @jsxImportSource preact */
// The parts of a channel's page, whatever the connector: its state, login, people, requests,
// invites and groups. What a connector's manifest says (names, hints) comes through `c.custom`.
import type { ComponentChildren } from 'preact'
import { useState } from 'preact/hooks'
import type { GroupMode, GroupRoute, RelayShown, RequestItem, SeenGroup } from '../protocol'
import {
  ago, answering, groupsSupported, hasSeveral, health, keyOf, kindOf, listed, nameOf, problemText, shown, shownBot, shownRoutes, titleOf, type Connection
} from './logic'
import type { SavePart } from './store'
import {
  Button, Card, Disclosure, Field, Icon, IconButton, Mark, Note, Pill, QrCode, SavedMark, Segmented, Select, Spinner, Switch, Tag, TextInput, useStore, type Badge
} from './ui'

export function ConnectorHead({ relay, c, kind, badges }: { relay: RelayShown; c: Connection; kind: string; badges?: Badge[] }) {
  const s = useStore()
  const hl = health(c)
  const locked = c.envManaged || !relay.editable
  return (
    <div class="conn-head">
      <Mark channel={kindOf(c)} icon={c.custom?.icon} size={36} />
      <div class="grow">
        <div class="conn-title">
          {titleOf(c)}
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

export function People({ c, locked }: { c: Connection; locked: boolean }) {
  const s = useStore()
  const d = s.draft(c)
  const { allowed } = shown(c, d)
  const own = c.custom?.people
  const telegram = !own && c.channel === 'telegram'
  const whatsapp = !own && c.channel === 'whatsapp'
  return (
    <Card title="Who can talk" icon="person" extra={<Saves c={c} part="people">{allowed.length ? <span class="count">{allowed.length}</span> : null}</Saves>}>
      <div class="stack">
        {allowed.length === 0 ? (
          <Note tone="warn">
            {telegram
              ? 'Nobody yet: the bot ignores every message until you add someone. Message the bot on Telegram: it answers with your user ID.'
              : whatsapp
                ? 'Nobody yet: the bot ignores every message until you add the phone numbers that may talk to it.'
                : 'Nobody yet: the bot ignores every message until you add someone.'}
          </Note>
        ) : (
          <div class="list">
            {allowed.map((p) => {
              const who = c.contacts?.[p]
              const label = own?.label ?? (telegram ? 'User ID' : whatsapp ? 'Phone number' : 'ID')
              const text = whatsapp ? `+${p}` : own ? p : `ID ${p}`
              const handle = who?.username ? `@${who.username}` : null
              const title = [who?.name, whatsapp && who?.name ? text : handle].filter(Boolean).join(' ')
              return (
                <div key={p} class="list-row person" title={`${label} ${p}`}>
                  <Icon name="person" size={16} />
                  <span class="grow">
                    {title ? <strong>{title}</strong> : null}
                    {own && title ? <CopyId id={p} label={label} value={p} /> : null}
                    {(telegram || own) && title ? null : <CopyId id={p} label={label} value={whatsapp && !title ? text : own ? p : `ID ${p}`} />}
                    {title ? null : <span class="muted small">Name appears once they write.</span>}
                  </span>
                  {telegram && title ? <IconButton icon="copy" label={`Copy user ID ${p}`} onClick={() => s.copy(p, label)} /> : null}
                  {locked ? null : (
                    <button type="button" class="chip-x" aria-label={`Remove ${title || text}`} title="Remove" disabled={!!s.state.busy} onClick={() => s.removePerson(c, p)}>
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
            label={own ? own.label : telegram ? 'Add by Telegram ID' : whatsapp ? 'Add a phone number' : 'Add someone'}
            hint={
              own
                ? own.hint
                : telegram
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
                onInput={(x) => s.type(c, { personInput: x, personError: null })}
                label={own?.label ?? (telegram ? 'Telegram user ID' : whatsapp ? 'Phone number' : 'ID')}
                placeholder={own ? own.placeholder : telegram ? '123456789' : whatsapp ? '+1 555 010 0100' : 'ID'}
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

function groupChoices(c: Connection, ticked: string[]): SeenGroup[] {
  const seen = c.seenGroups ?? []
  const missing = [...c.groups.allowed, ...ticked]
    .filter((id, i, all) => all.indexOf(id) === i && !seen.some((g) => g.id === id))
    .map((id) => ({ id, lastSeen: 0 }))
  return [...seen, ...missing]
}

/** Pending requests of a channel: who is waiting (not ignored, the bot still in the group). */
export function pending(c: Connection): RequestItem[] {
  return (c.requests ?? []).filter((r) => !r.ignored && !r.left)
}

function who(r: RequestItem): string {
  if (r.kind === 'group') return r.name ?? r.id
  return [r.name, r.username ? `@${r.username}` : null].filter(Boolean).join(' ') || r.id
}

/** People and groups that wrote to the bot without being allowed. Their text is untrusted:
 *  shown as plain text only. */
export function Requests({ c, locked }: { c: Connection; locked: boolean }) {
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
                <Icon name={r.kind === 'group' ? 'group' : 'person'} size={16} />
                <span class="grow">
                  <strong title={`ID ${r.id}`}>{who(r)}</strong>
                  {r.preview ? <span class="preview small" title="What they wrote (untrusted)">“{r.preview}”</span> : null}
                  <span class="muted small">
                    {r.count} {r.count === 1 ? 'message' : 'messages'} · first {ago(r.firstSeen, s.state.now)}
                  </span>
                </span>
                {locked ? null : <Answer c={c} r={r} />}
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
                  <Icon name={r.kind === 'group' ? 'group' : 'person'} size={16} />
                  <span class="grow">
                    <strong title={`ID ${r.id}`}>{who(r)}</strong>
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

/** Allow or ignore. A group on a connection of several bots is allowed for one of them. */
function Answer({ c, r }: { c: Connection; r: RequestItem }) {
  const s = useStore()
  const [bot, setBot] = useState<string | null>(null)
  const chosen = bot ?? c.bot ?? ''
  const pick = r.kind === 'group' && !!c.routes && (s.row(c.relay)?.bots.length ?? 0) > 1
  return (
    <span class="row answer">
      {pick ? <BotSelect c={c} label={`Who answers in ${who(r)}`} value={chosen} onChange={setBot} /> : null}
      <Button icon="check" variant="primary" small busy={`allow:${r.id}`} disabled={r.kind === 'group' && !!c.routes && !chosen} onClick={() => s.allowRequest(c, r, chosen)}>
        Allow
      </Button>
      <Button small busy={`mark:${r.id}`} onClick={() => s.markRequest(c, r, 'ignore')}>
        Ignore
      </Button>
    </span>
  )
}

/** One-time invites: a link (Telegram, or WhatsApp once the number is known) or a code to send. */
export function InviteCard({ c, locked }: { c: Connection; locked: boolean }) {
  const s = useStore()
  if (!c.strangersSupported || locked) return null
  const made = s.state.invites[keyOf(c)]
  const open = c.invites ?? []
  const platform = c.platform ?? c.channel
  const telegram = platform === 'telegram'
  const whatsapp = platform === 'whatsapp'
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

export function Groups({ c, locked }: { c: Connection; locked: boolean }) {
  const s = useStore()
  const readsGroups = groupsSupported(c)
  if (!readsGroups && !c.leaveGroupsSupported) return null
  if (c.routes) return <SharedGroups c={c} locked={locked} />
  const d = s.draft(c)
  const now = shown(c, d)
  const own = c.custom?.groupIds
  const telegram = !own && c.channel === 'telegram'
  const off = readsGroups && now.groupMode === 'off'
  const choices = groupChoices(c, now.groups).filter((g) => !off || now.groups.includes(g.id))
  return (
    <Card title="Groups" icon="group" extra={<Saves c={c} part="groups" />}>
      <div class="stack">
        {readsGroups ? (
          <Segmented label="When the bot reads groups" options={GROUP_MODES} value={now.groupMode} onChange={(m) => s.setGroupMode(c, m)} disabled={locked} />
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
              {!readsGroups ? 'This connector does not read groups.' : off ? 'Group messages are off.' : now.groupMode === 'mentions'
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
                        checked={now.groups.includes(g.id)}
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
              <Field label={own?.label ?? 'Add a group by ID'} hint={own?.hint} error={d.groupError}>
                <div class="input-row">
                  <TextInput
                    value={d.groupInput}
                    onInput={(x) => s.type(c, { groupInput: x, groupError: null })}
                    label="Group ID"
                    placeholder={own ? own.placeholder : telegram ? '-1001234567890' : c.channel === 'whatsapp' ? '120363000000000000@g.us' : undefined}
                    onEnter={() => s.addGroup(c)}
                    mono
                  />
                  <Button icon="plus" disabled={!d.groupInput.trim()} onClick={() => s.addGroup(c)}>
                    Add
                  </Button>
                </div>
              </Field>
            )}
            {readsGroups ? <Switch label="Anyone in these groups may talk to the bot" checked={now.anyone} onChange={(on) => s.setAnyone(c, on)} disabled={locked} /> : null}
            {telegram && now.groupMode === 'all' ? <Note tone="info">To read every message, turn privacy mode off with /setprivacy in @BotFather.</Note> : null}
          </div>
        )}
      </div>
    </Card>
  )
}

export function RemoveChannel({ c, locked }: { c: Connection; locked: boolean }) {
  const s = useStore()
  if (locked) return null
  const bots = c.routes ? answering(c).map((id) => nameOf(s.state.view!.bots, id)) : []
  return (
    <Disclosure icon="trash" title={`Remove ${titleOf(c)}`}>
      <p class="muted small">
        {c.custom || kindOf(c) === 'whatsapp'
          ? 'It stops and leaves the relay; the other channels stay. Its login stays on disk, so adding it again may not need a new one.'
          : 'The channel leaves the relay; you can add it again later.'}
        {bots.length ? ` ${listed(bots)} ${bots.length > 1 ? 'stop' : 'stops'} answering there.` : ''}
      </p>
      <div class="row">
        <Button icon="trash" variant="danger" busy={`remove:${c.id}`} onClick={() => s.remove(c)}>
          Remove {titleOf(c)}
        </Button>
      </div>
    </Disclosure>
  )
}

export function Locks({ c, relay }: { c: Connection; relay: RelayShown }) {
  if (c.envManaged) return <Note tone="info">Set by RELAY_* variables on the relay's machine: change it there.</Note>
  if (!relay.editable) return <Note tone="info">Read only: {relay.readOnly ?? 'the relay cannot change its settings'}.</Note>
  return null
}

/** Why a connector does not run, in the relay's words. What the connector itself wrote is quoted. */
export function Problem({ c, skip }: { c: Connection; skip?: string }) {
  const known = c.custom?.problem ?? c.problem
  if (known) {
    return (
      <Note tone={known.code === 'settings' ? 'warn' : 'danger'}>
        {known.message}
        <Said text={known.detail} />
      </Note>
    )
  }
  return c.enabled && c.detail && c.state !== 'connected' && c.state !== skip ? <Note tone="danger">{problemText(c)}</Note> : null
}

/** Text a connector wrote: always marked as its own, so it cannot pass for the panel's. */
export const Said = ({ text }: { text?: string | null }) =>
  text ? (
    <div class="said small">
      <span class="muted">The connector said:</span> <q>{text}</q>
    </div>
  ) : null

/** The mark of what saves by itself in a card, next to what its header holds. */
export function Saves({ c, part, children }: { c: Connection; part: SavePart; children?: ComponentChildren }) {
  const s = useStore()
  return (
    <span class="card-extra">
      <SavedMark state={s.state.saves[`${keyOf(c)}:${part}`] ?? 'idle'} />
      {children}
    </span>
  )
}

/** The QR code or code a connector waits with, and what to do with it. */
export function Pairing({ c, steps }: { c: Connection; steps: (byCode: boolean) => ComponentChildren[] }) {
  const s = useStore()
  if (!c.enabled || c.state !== 'pairing') return null
  const p = s.state.pairing[keyOf(c)]
  const byCode = p?.kind === 'code'
  return (
    <Card title={kindOf(c) === 'whatsapp' ? 'Link the phone' : 'Log in'} icon="qr">
      <div class="pair">
        {p?.qr ? (
          <QrCode size={p.qr.size} path={p.qr.path} label="Login QR code" />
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
          {steps(byCode).map((x, i) => <li key={i}>{x}</li>)}
        </ol>
      </div>
    </Card>
  )
}

// --- Who answers ------------------------------------------------------------------------------

/** The bots of a connection's relay to choose from, by name. */
function BotSelect({ c, label, value, nobody, onChange, disabled }: {
  c: Connection; label: string; value: string; nobody?: string; onChange: (bot: string) => void; disabled?: boolean
}) {
  const s = useStore()
  const { bots } = s.state.view!
  const options = (s.row(c.relay)?.bots ?? []).map((id) => ({ value: id, label: nameOf(bots, id), detail: bots.find((b) => b.id === id)?.unlisted ? 'not in Orca' : undefined }))
  return (
    <Select label={label} value={value} placeholder="Pick a bot" disabled={disabled} onChange={onChange}
      options={[...options, ...(nobody ? [{ value: '', label: nobody }] : [])]} />
  )
}

const severalOn = (s: ReturnType<typeof useStore>, c: Connection) =>
  s.state.several[keyOf(c)] === true || hasSeveral(shownBot(c, s.draft(c)), shownRoutes(c, s.draft(c)))

/** Which bot has this connection, or its private chats. Not shown while there is only one bot. */
export function WhoAnswers({ c, locked }: { c: Connection; locked: boolean }) {
  const s = useStore()
  const { bots } = s.state.view!
  if (bots.length < 2 && (!c.routes || c.bot === bots[0]?.id)) return null
  if (!c.routes) {
    const name = nameOf(bots, c.relay)
    return (
      <Card title="Who answers" icon="bot">
        <strong>{name}</strong>
        <p class="muted small">This connection is in the relay of {name} alone. To let other bots answer here, move {name} to the shared relay first.</p>
        {s.row(c.relay)?.link.kind === 'local' ? (
          <button type="button" class="link-like" onClick={() => s.openRelay(c.relay)}>Relay <Icon name="chevron" size={14} /></button>
        ) : null}
      </Card>
    )
  }
  const several = severalOn(s, c)
  const bot = shownBot(c, s.draft(c)) ?? ''
  const canSplit = groupsSupported(c) && (s.row(c.relay)?.bots.length ?? 0) > 1
  return (
    <Card title="Who answers" icon="bot" extra={<Saves c={c} part="bots" />}>
      <div class="stack">
        {canSplit || several ? (
          <Segmented label="How many bots answer" disabled={locked} value={several ? 'several' : 'one'}
            options={[{ value: 'one', label: 'One bot' }, { value: 'several', label: 'Several bots' }]}
            onChange={(x) => (x === 'one' ? s.oneBot(c) : s.set({ several: { ...s.state.several, [keyOf(c)]: true } }))} />
        ) : null}
        {several ? (
          <Field label="Private chats" hint="Each group has its own bot below.">
            <BotSelect c={c} label="Private chats" value={bot} nobody="Nobody" disabled={locked} onChange={(b) => void s.setBot(c, b, false)} />
          </Field>
        ) : (
          <BotSelect c={c} label="Bot that answers" value={bot} nobody="No bot" disabled={locked} onChange={(b) => void s.setBot(c, b, true)} />
        )}
        {bot || several ? null : <Note tone="info">No bot answers here: messages are not taken, and nothing is kept.</Note>}
      </div>
    </Card>
  )
}

const READS: { value: GroupRoute['read']; label: string }[] = [
  { value: 'mentions', label: 'When mentioned' },
  { value: 'all', label: 'Every message' }
]

/** The groups of a connection in a relay for several bots: ticked for its one bot, or each with its own. */
function SharedGroups({ c, locked }: { c: Connection; locked: boolean }) {
  const s = useStore()
  const d = s.draft(c)
  const several = severalOn(s, c)
  const bot = shownBot(c, d)
  const routes = shownRoutes(c, d)
  const [next, setNext] = useState<GroupRoute['read']>('mentions')
  const own = c.custom?.groupIds
  const names = new Map((c.seenGroups ?? []).map((g) => [g.id, g.name]))
  const ids = [...new Set([...(c.seenGroups ?? []).map((g) => g.id), ...routes.map((r) => r.id)])]
  const live = routes.filter((r) => r.bot !== null && !r.closed)
  const reads = [...new Set(live.map((r) => r.read))]
  const read = reads.length === 1 ? reads[0] : reads.length ? '' : next
  const setRead = (value: GroupRoute['read']) => {
    setNext(value)
    if (live.length) void s.setRoutes(c, live.map((r) => r.id), { read: value })
  }
  const busy = locked || !!s.state.busy
  const readsGroups = groupsSupported(c)
  return (
    <Card title="Groups" icon="group" extra={<Saves c={c} part="groups" />}>
      <div class="stack">
        {readsGroups && !several ? (
          <Field label="What the bot reads in the groups ticked below">
            <Select label="What the bot reads in groups" value={read} options={READS} placeholder="Different per group" disabled={busy} onChange={setRead} />
          </Field>
        ) : null}
        {!readsGroups ? <p class="muted small">This connector does not read groups.</p> : ids.length === 0 ? (
          <Note tone="info">Add the bot to a group and send a message there: the group shows up here.</Note>
        ) : (
          <div class="list">
            {ids.map((id) => {
              const r = routes.find((x) => x.id === id)
              const name = names.get(id)
              const title = name ?? `Group ID ${id}`
              return (
                <div key={id} class={`list-row ${several ? 'route' : 'check-row'}`} title={`Group ID ${id}`}>
                  {several || r?.closed ? <Icon name="group" size={16} /> : (
                    <label class="row">
                      <input type="checkbox" aria-label={title} checked={r?.bot != null} disabled={busy || !bot}
                        onChange={(e) => void s.setRoutes(c, [id], e.currentTarget.checked ? { bot: bot ?? '', read: read || 'mentions' } : { remove: true })} />
                      <Icon name="group" size={16} />
                    </label>
                  )}
                  <span class="grow">
                    {name ? <strong>{name}</strong> : null}
                    <CopyId id={id} label="Group ID" value={`ID ${id}`} />
                    {name ? null : <span class="muted small">Title appears after the bot sees a message.</span>}
                  </span>
                  {r?.closed ? (
                    <div class="closed">
                      <Note tone="danger">
                        Closed: its entry in relay.toml has a mistake, so no bot answers here. Set it again to write the entry anew.
                        <div class="row note-action">
                          <Button small disabled={busy || !(r.bot ?? bot)} onClick={() => s.setRoutes(c, [id], { bot: r.bot ?? bot ?? '' })}>Set it again</Button>
                        </div>
                      </Note>
                    </div>
                  ) : several ? (
                    <div class="route-picks">
                      {r?.bot ? <Select label={`What the bot reads in ${title}`} value={r.read} options={READS} disabled={busy} onChange={(value) => void s.setRoutes(c, [id], { read: value })} /> : null}
                      <BotSelect c={c} label={`Who answers in ${title}`} value={r?.bot ?? ''} nobody="Nobody" disabled={busy} onChange={(b) => void s.setRoutes(c, [id], { bot: b })} />
                    </div>
                  ) : null}
                </div>
              )
            })}
          </div>
        )}
        {locked || !readsGroups || !bot ? null : (
          <Field label={own?.label ?? 'Add a group by ID'} hint={own?.hint} error={d.groupError}>
            <div class="input-row">
              <TextInput value={d.groupInput} onInput={(x) => s.type(c, { groupInput: x, groupError: null })} label="Group ID"
                placeholder={own ? own.placeholder : kindOf(c) === 'telegram' ? '-1001234567890' : kindOf(c) === 'whatsapp' ? '120363000000000000@g.us' : undefined}
                onEnter={() => s.addGroup(c)} mono />
              <Button icon="plus" disabled={!d.groupInput.trim()} onClick={() => s.addGroup(c)}>Add</Button>
            </div>
          </Field>
        )}
        {readsGroups && live.length ? (
          <Switch label={several ? 'Anyone in these groups may talk to their bot' : 'Anyone in these groups may talk to the bot'} checked={live.every((r) => r.senders === 'anyone')} disabled={busy}
            onChange={(on) => void s.setRoutes(c, live.map((r) => r.id), { senders: on ? 'anyone' : 'allowed' })} />
        ) : null}
        {c.leaveGroupsSupported ? (
          <Switch label={`Leave groups you have not allowed after ${c.autoLeaveMinutes ?? 10} minutes`} checked={c.autoLeaveMinutes != null} disabled={locked}
            onChange={(on) => s.setAutoLeave(c, on)} />
        ) : null}
        {kindOf(c) === 'telegram' ? (
          <Note tone="info">
            In @BotFather, <code>/setjoingroups</code> stops others from adding the bot to groups. To read every message, turn privacy mode off with <code>/setprivacy</code>.
          </Note>
        ) : null}
      </div>
    </Card>
  )
}

/** Back to one bot: the groups that change hands, before they do. */
export function ConfirmOneBot() {
  const s = useStore()
  const asked = s.state.confirmOne
  const c = asked && s.connector(asked.key)
  if (!asked || !c) return null
  const { bots } = s.state.view!
  const to = asked.bot ? nameOf(bots, asked.bot) : 'nobody'
  return (
    <div class="modal-back" role="presentation">
      <div class="modal" role="alertdialog" aria-modal="true" aria-labelledby="one-title">
        <h2 id="one-title">One bot for {titleOf(c)}?</h2>
        <p>These groups go to {to}, who starts there with an empty history:</p>
        <ul class="list-plain">
          {asked.groups.map((g) => (
            <li key={g.id} title={`Group ID ${g.id}`}>{c.seenGroups?.find((x) => x.id === g.id)?.name ?? `Group ID ${g.id}`}, until now {nameOf(bots, g.from)}</li>
          ))}
        </ul>
        <div class="row end">
          <Button variant="ghost" onClick={() => s.set({ confirmOne: null })}>Cancel</Button>
          <Button variant="primary" onClick={() => s.takeOver()}>Give them to {to}</Button>
        </div>
      </div>
    </div>
  )
}
