/** @jsxImportSource preact */
// Connectors of the owner's own: choosing one, reviewing what it would run, and its page, built
// from what its manifest declares. Texts from a manifest are the connector's: they never stand
// where the panel gives its own warnings.
import type { ComponentChildren, JSX } from 'preact'
import { useEffect, useRef, useState } from 'preact/hooks'
import type { Connector, ConnectorSetting, Job, RelayInfo, Review } from '../protocol'
import { ConnectorHead, Groups, InviteCard, Locks, Pairing, People, Problem, RemoveChannel, Requests, Said, Saves } from './channel'
import { ago, checkChannel, commandText, connectorsOn, missingSetting, titleOf, unwatched, type Linked } from './logic'
import { Button, Card, Disclosure, Empty, ExternalLink, Facts, Field, Icon, Mark, Note, SecretField, Select, Spinner, Switch, TextInput, useStore } from './ui'

const GUIDE = 'https://github.com/jonasbpa/orca-messenger-relay/blob/main/docs/connectors.md'

export function Custom({ v, down, missing }: { v: Linked; down: JSX.Element; missing: ComponentChildren }) {
  const s = useStore()
  const relay = v.relay
  if (!relay) return down
  const list = connectorsOn(relay, 'custom')
  const a = s.state.adding
  const local = v.link.kind === 'local'
  const adding = a.review && !a.again
  return (
    <div class="stack-lg">
      {list.length ? missing : null}
      {list.map((c) => <CustomConnector key={c.id} relay={relay} c={c} local={local} />)}
      {!local ? (
        <Note tone="info">Connectors of your own are added on the relay's computer.</Note>
      ) : adding ? (
        <ReviewCard relay={relay} review={a.review!} />
      ) : (
        <Choose first={list.length === 0} disabled={!relay.editable} />
      )}
    </div>
  )
}

/** Picking the folder or program. Nothing in it runs. */
function Choose({ first, disabled }: { first: boolean; disabled: boolean }) {
  const s = useStore()
  const a = s.state.adding
  const buttons = (
    <>
      <Button icon="plus" variant={first ? 'primary' : 'secondary'} disabled={disabled} onClick={() => s.chooseConnector('folder')}>
        Choose folder
      </Button>
      <Button variant="ghost" disabled={disabled} onClick={() => s.chooseConnector('program')}>
        Choose program
      </Button>
    </>
  )
  return (
    <>
      {first ? (
        <Empty
          art={<Mark channel="custom" size={44} />}
          title="Add a connector"
          text={<>Bring another messenger with a connector of your own. You see what it runs before anything starts. <ExternalLink href={GUIDE}>How to write one</ExternalLink></>}
        >
          {buttons}
        </Empty>
      ) : (
        <Card title="Add a connector" icon="plus"><div class="row">{buttons}</div></Card>
      )}
      {a.typed ? (
        <Field label="Path of the folder or program">
          <div class="input-row">
            <TextInput value={a.path} onInput={(path) => s.adding({ path })} label="Path of the folder or program" onEnter={() => s.review(a.path)} mono />
            <Button busy="review" disabled={disabled || !a.path.trim()} onClick={() => s.review(a.path)}>Review</Button>
          </div>
        </Field>
      ) : null}
      {a.problem && !a.again ? (
        <Note tone="danger">
          {a.problem.message}
          {a.path ? <div class="mono small path">{a.path}</div> : null}
        </Note>
      ) : null}
    </>
  )
}

const Code = ({ children }: { children: string }) => <code class="mono command">{children}</code>

/** What the connector is and what it would run, before the owner lets it. */
function ReviewCard({ relay, review }: { relay: RelayInfo; review: Review }) {
  const s = useStore()
  const a = s.state.adding
  const m = review.manifest
  const name = m?.name ?? a.id
  const running = a.job?.state === 'running' ? a.job : null
  const connecting = s.state.busy === 'connect'
  const channelError = a.again ? null : checkChannel(a.channel.trim(), relay.connectors)
  const needsInstall = !!review.install && !review.install.done
  const missing = review.needs.some((n) => !n.path)
  const open = unwatched(review)
  return (
    <Card title={a.again ? 'Review again' : 'Review before it runs'} icon="shield">
      <div class="stack">
        <div class="conn-head">
          <Mark channel="custom" icon={m?.icon} size={36} />
          <div class="grow">
            <div class="conn-title">{name}</div>
            <div class="muted small">{[m?.version ? `v${m.version}` : null, m?.description ? `“${m.description}”` : null].filter(Boolean).join(' · ') || 'A program without a manifest'}</div>
          </div>
        </div>
        <Field label="Runs"><Code>{commandText(review.command)}</Code></Field>
        {m ? null : (
          <Field label="Arguments" hint="Press Enter to apply. Quote one with spaces.">
            <TextInput value={a.args} onInput={(args) => s.adding({ args })} label="Arguments" onEnter={() => s.review(a.path, a.args, a.again)} disabled={!!running} mono />
          </Field>
        )}
        {review.needs.map((n) => (
          <div key={n.name} class={n.path ? 'field-ok' : 'field-error'}>
            <Icon name={n.path ? 'check' : 'alert'} size={13} />
            {n.name}{n.min ? ` ${n.min} or newer` : ''}{n.path ? '' : ' is not installed.'}
            {!n.path && n.url ? <ExternalLink href={n.url}>Get it</ExternalLink> : null}
          </div>
        ))}
        {review.install ? (
          needsInstall ? (
            <Field label="Dependencies" hint="Installing runs scripts from the packages too.">
              <div class="stack">
                <Code>{commandText(review.install.command)}</Code>
                <div class="row">
                  <Button icon="download" small disabled={!a.trusted || !!running || missing} onClick={() => s.runJob('install')}>Install</Button>
                </div>
              </div>
            </Field>
          ) : (
            <div class="field-ok"><Icon name="check" size={13} />Dependencies installed</div>
          )
        ) : null}
        {a.again ? null : (
          <Field label="Channel" hint={a.returning ? 'An earlier login of this connector is still here and is used again.' : 'The name bots use for it.'} error={channelError}>
            <TextInput value={a.channel} onInput={(channel) => s.adding({ channel })} label="Channel" disabled={!!running} mono />
          </Field>
        )}
        <Disclosure icon="info" title="Details">
          <Facts
            items={[
              { label: 'Folder', value: <span class="mono small path">{review.dir}</span> },
              review.watched ? { label: 'Watched files', value: <span class="mono small path">{review.watched.files.join(', ')}</span> } : null,
              { label: 'Fingerprint', value: <span class="mono small path">{review.digest}</span> },
              m?.homepage ? { label: 'Website', value: <ExternalLink href={m.homepage}>{m.homepage.replace('https://', '')}</ExternalLink> } : null
            ]}
          />
        </Disclosure>
        <Note tone={open.tone}>{open.text}</Note>
        <label class="row trust">
          <input type="checkbox" checked={a.trusted} disabled={!!running || connecting} onChange={(e) => s.adding({ trusted: e.currentTarget.checked })} />
          <span class="grow">I trust this program. It runs with my user's access to this computer.</span>
        </label>
        {a.problem ? <JobProblem job={a.job} message={a.problem.message} detail={a.problem.detail} /> : null}
        {running ? (
          <Running job={running} />
        ) : (
          <div class="row">
            <Button icon="link" variant="primary" busy="connect" disabled={!a.trusted || needsInstall || missing || !!channelError} onClick={() => s.connect()}>
              {a.again ? 'Check and approve' : 'Check and connect'}
            </Button>
            {a.problem?.code === 'conformance' ? <Button disabled={!!channelError} onClick={() => s.connect(true)}>{a.again ? 'Approve anyway' : 'Connect anyway'}</Button> : null}
            <Button variant="ghost" disabled={connecting} onClick={() => s.stopAdding()}>Cancel</Button>
          </div>
        )}
      </div>
    </Card>
  )
}

function Running({ job }: { job: Job }) {
  const s = useStore()
  const last = job.output.at(-1)
  return (
    <div class="status-rows">
      <div class="job">
        <Spinner />
        <span class="grow">
          {job.kind === 'install' ? 'Installing…' : 'Checking…'}
          {last ? <span class="muted small mono job-line">{last}</span> : null}
        </span>
        <Button small onClick={() => s.cancelJob()}>Stop</Button>
      </div>
    </div>
  )
}

function JobProblem({ job, message, detail }: { job: Job | null; message: string; detail?: string }) {
  const lines = job?.state === 'failed' ? (job.failed.length ? job.failed.map((f) => `${f.name}: ${f.detail ?? ''}`) : job.output) : []
  return (
    <>
      <Note tone="danger">
        {message}
        <Said text={detail} />
      </Note>
      {lines.length ? (
        <Disclosure icon="terminal" title={job?.failed.length ? 'Failed checks' : 'Its output'}>
          <pre class="mono small output">{lines.join('\n')}</pre>
        </Disclosure>
      ) : null}
    </>
  )
}

function CustomConnector({ relay, c, local }: { relay: RelayInfo; c: Connector; local: boolean }) {
  const s = useStore()
  const a = s.state.adding
  const locked = c.envManaged || !relay.editable
  const own = c.custom
  const reviewing = a.again === c.id
  const changed = !!own?.problem || c.problem?.code === 'needsReview'
  return (
    <div class="stack-lg">
      <ConnectorHead relay={relay} c={c} kind={`Your own connector · channel ${c.channel}`} />
      <Locks c={c} relay={relay} />
      {reviewing && a.review ? (
        <ReviewCard relay={relay} review={a.review} />
      ) : (
        <>
          <Problem c={c} skip="pairing" />
          {reviewing && a.problem ? <Note tone="danger">{a.problem.message}</Note> : null}
          {changed ? (
            local ? (
              <div class="row">
                <Button icon="shield" variant="primary" busy="review" disabled={locked} onClick={() => s.reviewAgain(c)}>Review again</Button>
              </div>
            ) : (
              <Note tone="info">Review it on the relay's computer.</Note>
            )
          ) : null}
        </>
      )}
      <Pairing
        c={c}
        steps={(byCode) =>
          own?.loginSteps.length ? own.loginSteps : [byCode ? 'Type this code where the messenger asks for it.' : 'Scan this code with the messenger. It renews by itself.']}
      />
      {c.state === 'loggedOut' ? <Note tone="danger">It was logged out. Turn it off and on again to log in.</Note> : null}
      {own?.settings.length ? <OwnSettings c={c} settings={own.settings} locked={locked || !local} local={local} /> : null}
      <Requests c={c} locked={locked} />
      <People c={c} locked={locked} />
      <InviteCard c={c} locked={locked} />
      <Groups c={c} locked={locked} />
      {c.lastInbound ? <p class="muted small">Last message {ago(Date.parse(c.lastInbound), s.state.now)}.</p> : null}
      {own?.command ? (
        <Disclosure icon="terminal" title="What it runs">
          <Code>{commandText(own.command)}</Code>
          {own.folder ? <div class="mono small path muted">{own.folder}</div> : null}
          <div class="muted small">{[own.version ? `v${own.version}` : null, c.id === c.channel ? null : `ID ${c.id}`].filter(Boolean).join(' · ')}</div>
          {own.homepage ? <ExternalLink href={own.homepage}>{own.homepage.replace('https://', '')}</ExternalLink> : null}
        </Disclosure>
      ) : null}
      <RemoveChannel c={c} locked={locked} />
    </div>
  )
}

function OwnSettings({ c, settings, locked, local }: { c: Connector; settings: ConnectorSetting[]; locked: boolean; local: boolean }) {
  return (
    <Card title="Settings" icon="settings" extra={<Saves c={c} part="settings" />}>
      <div class="stack">
        {settings.map((x) => <OwnSetting key={x.key} c={c} x={x} locked={locked} />)}
        {local ? null : <p class="muted small">Change these on the relay's computer.</p>}
      </div>
    </Card>
  )
}

/** One setting: a pick saves at once, typed text when the field is left or Enter is pressed. */
function OwnSetting({ c, x, locked }: { c: Connector; x: ConnectorSetting; locked: boolean }) {
  const s = useStore()
  const saved = x.type === 'secret' ? '' : String(x.value ?? '')
  const [text, setText] = useState(saved)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => setText(saved), [saved, x.set])
  const sending = useRef<string | boolean | null>(null)
  const save = async (value: string | boolean) => {
    // Enter saves, and leaving the field right after says the same thing again.
    if (value === saved || value === sending.current) return
    sending.current = value
    const wrong = await s.saveSetting(c, x, value)
    sending.current = null
    setError(wrong)
    if (!wrong && x.type === 'secret') setText('')
  }
  // Moving to a button of the same field (Show, Choose) is not leaving it.
  const leave = (e: FocusEvent & { currentTarget: HTMLDivElement }) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) void save(text)
  }
  const hint = error ? undefined : x.hint
  const label = x.required ? x.label : `${x.label} (optional)`
  const wrong = error ?? (missingSetting(x) && !text ? 'Needed before it can start.' : null)
  if (x.type === 'switch') {
    return <Switch label={x.label} checked={(x.value ?? x.default) === true} onChange={(on) => void save(on)} disabled={locked} />
  }
  if (x.type === 'choice') {
    return (
      <Field label={x.label} hint={hint} error={wrong}>
        <Select label={x.label} value={String(x.value ?? x.default ?? '')} options={x.options ?? []} onChange={(v) => void save(v)} disabled={locked} />
      </Field>
    )
  }
  if (x.type === 'secret') {
    return (
      <div onFocusOut={leave}>
        <SecretField label={label} value={text} saved={x.set} onInput={setText} onEnter={() => void save(text)} placeholder={x.set ? undefined : x.placeholder}
          status={wrong ? { kind: 'bad', text: wrong } : null} hint={hint} disabled={locked} />
      </div>
    )
  }
  const path = x.type === 'file' || x.type === 'folder'
  const choose = async () => {
    const picked = await s.pickPath(x.type === 'folder' ? 'folder' : 'program')
    if (!picked) return
    setText(picked)
    await save(picked)
  }
  return (
    <Field label={label} hint={hint} error={wrong}>
      <div class="input-row" onFocusOut={leave}>
        <TextInput value={text} onInput={setText} label={x.label} placeholder={x.placeholder ?? (x.default == null ? undefined : String(x.default))}
          onEnter={() => void save(text)} disabled={locked} mono={path} />
        {path && !locked ? <Button onClick={choose}>Choose…</Button> : null}
      </div>
    </Field>
  )
}
