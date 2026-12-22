/** @jsxImportSource preact */
// The parts of a channel's page, whatever the connector: its state, login, people, requests,
// invites and groups. What a connector's manifest says (names, hints) comes through `c.custom`.
import type { ComponentChildren } from 'preact'
import type { Connector, GroupMode, RelayInfo, RequestItem, SeenGroup } from '../protocol'
import { ago, groupsSupported, health, problemText, shown, tabOf, titleOf } from './logic'
import type { SavePart } from './store'
import {
  Button, Card, Disclosure, Field, Icon, IconButton, Mark, Note, Pill, QrCode, SavedMark, Segmented, Spinner, Switch, Tag, TextInput, useStore, type Badge
} from './ui'

export function ConnectorHead({ relay, c, kind, badges }: { relay: RelayInfo; c: Connector; kind: string; badges?: Badge[] }) {
  const s = useStore()
  const hl = health(c)
  const locked = c.envManaged || !relay.editable
  return (
    <div class="conn-head">
      <Mark channel={tabOf(c)} icon={c.custom?.icon} size={36} />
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

export function People({ c, locked }: { c: Connector; locked: boolean }) {
  const s = useStore()
  const d = s.draft(c)
  const { allowed } = shown(c, d)
  const own = c.custom?.people
  const telegram = !own && c.channel === 'telegram'
  const whatsapp = !own && c.channel === 'whatsapp'
  return (
    <Card title="Who can talk" icon="users" extra={<Saves c={c} part="people">{allowed.length ? <span class="count">{allowed.length}</span> : null}</Saves>}>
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
              const title = [who?.name, (whatsapp || own) && who?.name ? text : handle].filter(Boolean).join(' ')
              return (
                <div key={p} class="list-row person" title={`${label} ${p}`}>
                  <Icon name="users" size={16} />
                  <span class="grow">
                    {title ? <strong>{title}</strong> : null}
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
export function Requests({ c, locked }: { c: Connector; locked: boolean }) {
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
export function InviteCard({ c, locked }: { c: Connector; locked: boolean }) {
  const s = useStore()
  if (!c.strangersSupported || locked) return null
  const made = s.state.invites[c.id]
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

export function Groups({ c, locked }: { c: Connector; locked: boolean }) {
  const s = useStore()
  const readsGroups = groupsSupported(c)
  if (!readsGroups && !c.leaveGroupsSupported) return null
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

export function RemoveChannel({ c, locked }: { c: Connector; locked: boolean }) {
  const s = useStore()
  if (locked) return null
  return (
    <Disclosure icon="trash" title={`Remove ${titleOf(c)}`}>
      <p class="muted small">
        {c.custom || tabOf(c) === 'whatsapp'
          ? 'It stops and leaves the relay; the other channels stay. Its login stays on disk, so adding it again may not need a new one.'
          : 'The channel leaves the relay; you can add it again later.'}
      </p>
      <div class="row">
        <Button icon="trash" variant="danger" busy={`remove:${c.id}`} onClick={() => s.remove(c)}>
          Remove {titleOf(c)}
        </Button>
      </div>
    </Disclosure>
  )
}

export function Locks({ c, relay }: { c: Connector; relay: RelayInfo }) {
  if (c.envManaged) return <Note tone="info">Set by RELAY_* variables on the relay's machine: change it there.</Note>
  if (!relay.editable) return <Note tone="info">Read only: {relay.readOnly ?? 'the relay cannot change its settings'}.</Note>
  return null
}

/** Why a connector does not run, in the relay's words. What the connector itself wrote is quoted. */
export function Problem({ c, skip }: { c: Connector; skip?: string }) {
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
export function Saves({ c, part, children }: { c: Connector; part: SavePart; children?: ComponentChildren }) {
  const s = useStore()
  return (
    <span class="card-extra">
      <SavedMark state={s.state.saves[`${c.id}:${part}`] ?? 'idle'} />
      {children}
    </span>
  )
}

/** The QR code or code a connector waits with, and what to do with it. */
export function Pairing({ c, steps }: { c: Connector; steps: (byCode: boolean) => ComponentChildren[] }) {
  const s = useStore()
  if (!c.enabled || c.state !== 'pairing') return null
  const p = s.state.pairing[c.id]
  const byCode = p?.kind === 'code'
  return (
    <Card title={tabOf(c) === 'whatsapp' ? 'Link the phone' : 'Log in'} icon="qr">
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
