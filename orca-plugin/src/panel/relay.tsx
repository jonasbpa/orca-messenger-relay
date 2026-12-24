/** @jsxImportSource preact */
// The Relay tab: every relay, how each runs, its program and what it transcribes with. Nothing
// here depends on the bot selected in Orca.
import type { LeftRelay, MoveRow, RelayMode, RelayRow } from '../protocol'
import { listed, localBuild, nameOf, titleOf } from './logic'
import { Programs } from './transcription'
import { Button, Card, Choices, Disclosure, Dot, Empty, ExternalLink, Facts, Field, Icon, Note, Pill, TextInput, useStore, type Tone } from './ui'

export function relayTone(row: RelayRow): { tone: Tone; text: string } {
  if (row.link.moving) return row.link.moveError ? { tone: 'bad', text: 'half moved' } : { tone: 'warn', text: 'moving' }
  if (row.link.updating) return { tone: 'warn', text: 'updating' }
  if (row.relay) return { tone: 'ok', text: 'running' }
  if (row.link.running && row.link.upgradeNeeded) return { tone: 'warn', text: 'update needed' }
  if (row.link.running) return { tone: 'bad', text: 'not answering' }
  // A relay the panel set up that is not running, and was not stopped by the owner, failed.
  if (row.link.mode && row.link.stopped === false) return { tone: 'bad', text: 'not starting' }
  return { tone: 'warn', text: 'stopped' }
}

const capital = (text: string) => text[0].toUpperCase() + text.slice(1)

export function RelayTab() {
  const s = useStore()
  const view = s.state.view!
  // One whose bot Orca does not have has a card of its own, which can only remove it.
  const rows = s.relays
  const row = s.relay && rows.includes(s.relay) ? s.relay : null
  if (row) {
    return (
      <div class="stack-lg">
        {rows.length > 1 ? <Back label="All relays" onClick={() => s.openRelay(null)} /> : null}
        {view.problem ? <Note tone="danger">{view.problem}</Note> : null}
        <UnreadableMoves />
        {rows.length > 1 ? null : <WaitingMoves except={row} />}
        <RelayPage row={row} />
        {rows.length > 1 ? null : <LeftRelays />}
      </div>
    )
  }
  return (
    <div class="stack-lg">
      {view.problem ? <Note tone="danger">{view.problem}</Note> : null}
      <UnreadableMoves />
      {rows.length ? (
        <div class="list">
          {rows.map((r) => (
            <button key={r.key} type="button" class="list-row" onClick={() => s.openRelay(r.key)}>
              <Icon name="relay" size={18} />
              <span class="grow">
                <strong>{s.relayName(r, true)}</strong>
                <span class="muted small">{r.link.kind === 'remote' ? 'On another computer' : r.shared ? r.bots.map((id) => nameOf(view.bots, id)).join(', ') : 'On this computer'}</span>
              </span>
              <Pill tone={relayTone(r).tone}>{capital(relayTone(r).text)}</Pill>
              <Icon name="chevron" size={14} class="muted" />
            </button>
          ))}
        </div>
      ) : (
        <Empty art={<Icon name="relay" size={28} />} title="No relay yet" text="Pick a bot on the Bots tab to set its relay up.">
          <Button icon="bot" variant="primary" onClick={() => s.setTab('bots')}>Go to Bots</Button>
        </Empty>
      )}
      {rows.length ? null : <InstallCard row={null} />}
      {rows.length ? null : <Program row={null} />}
      <WaitingMoves />
      <LeftRelays />
    </div>
  )
}

export function Back({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button type="button" class="link-like back" onClick={onClick}>
      <Icon name="chevron" size={14} />
      {label}
    </button>
  )
}

function RelayPage({ row }: { row: RelayRow }) {
  const s = useStore()
  const { link, relay } = row
  const { bots } = s.state.view!
  const status = relayTone(row)
  const waiting = relay?.bots.reduce((n, b) => n + (b.pending?.buffered ?? 0), 0)
  return (
    <>
      <Card title={s.relayName(row, true)} icon="service">
        <div class="stack">
          <div class="row between">
            <div class="big-status">
              <Dot tone={status.tone} />
              <strong>{capital(status.text)}</strong>
              {relay ? <span class="muted small">v{relay.version}</span> : null}
            </div>
            {link.mode && !link.updating ? (
              relay ? (
                <Button icon="stop" busy="stop" onClick={() => s.askStop(row)}>
                  Stop
                </Button>
              ) : link.programMissing ? null : (
                <Button icon="play" variant="primary" busy="start" onClick={() => s.start(row)}>
                  Start
                </Button>
              )
            ) : null}
          </div>
          <Facts
            items={[
              row.shared ? { label: 'Bots', value: row.bots.map((id) => nameOf(bots, id)).join(', ') || 'None' } : null,
              { label: 'Address', value: <span class="mono">{link.url}</span> },
              { label: 'Found', value: link.kind === 'local' ? 'On this computer' : 'Linked by URL and token' },
              row.configFile ? { label: 'Settings file', value: <span class="mono small">{row.configFile}</span> } : null,
              waiting === undefined ? null : { label: 'Waiting messages', value: String(waiting) }
            ]}
          />
          {row.error ? <Note tone="danger">{row.error}</Note> : null}
          {status.text === 'not starting' ? <Note tone="danger">It should run but does not start. Its log, in the logs folder next to its settings file, says why. Then press Start.</Note> : null}
        </div>
      </Card>
      <MoveCard row={row} />
      <SettingsProblems row={row} />
      <InstallCard row={row} />
      {link.updating ? (
        <Card title="Update relay" icon="download">
          <p class="muted">Messages wait until every bot and connection is back. If one does not come back, the previous version runs again by itself.</p>
        </Card>
      ) : <RelayUpgradeCard row={row} />}
      {link.mode && !link.updating ? (
        <Card title="How it runs" icon="power">
          <div class="stack">
            <Choices label="How the relay runs" options={MODES} value={link.mode} onChange={(m) => s.setMode(row, m)} busyPrefix="mode:" />
            <p class="muted small">Switching moves the same relay: same channels, same settings.</p>
            {link.serviceLeft ? (
              <>
                <Note tone="warn">
                  A switch did not finish, and this relay’s logon service may still be registered. It would start the relay at logon too.
                </Note>
                <div class="row">
                  <Button icon="trash" variant="danger" busy="leftService" onClick={() => s.removeLeftService(row)}>
                    Remove logon service
                  </Button>
                </div>
              </>
            ) : null}
            {link.serviceMissing ? (
              <>
                <Note tone="warn">This relay runs now, but it is not set up to start at your next logon.</Note>
                <div class="row">
                  <Button icon="power" variant="primary" busy="registerService" onClick={() => s.registerService(row)}>
                    Set up logon service
                  </Button>
                </div>
              </>
            ) : null}
          </div>
        </Card>
      ) : row.shared || link.updating || link.moving ? null : (
        <Card title="Link" icon="link">
          <div class="stack">
            <p class="muted small">
              {link.kind === 'remote'
                ? 'Forgetting the relay removes its URL and admin token from Orca. The relay keeps running.'
                : `This panel did not set this relay up. Unlinking keeps it running; it stops serving ${nameOf(bots, row.key)}.`}
            </p>
            <div class="row">
              <Button icon="unlink" variant="danger" busy="unlink" onClick={() => s.unlink(row)}>
                {link.kind === 'remote' ? 'Forget relay' : 'Unlink relay'}
              </Button>
            </div>
          </div>
        </Card>
      )}
      {row.shared ? <Moved /> : null}
      {relay ? <Programs key={row.key} row={row} /> : null}
      {link.moving ? null : <Program row={row} />}
      {link.mode && !link.updating ? <RemoveRelayCard row={row} /> : null}
    </>
  )
}

// --- One relay for all bots ------------------------------------------------------------------

/** What a relay of one bot offers: to join the shared one. */
function MoveCard({ row }: { row: RelayRow }) {
  const s = useStore()
  const { link, configFile: config } = row
  const name = nameOf(s.state.view!.bots, row.key)
  if (link.moving) {
    const move = s.state.view!.moves?.find((m) => m.botId === row.key && (m.state === 'moving' || m.state === 'undoing'))
    return (
      <Card title={move?.state === 'undoing' ? 'Moving back' : 'Moving to the shared relay'} icon="relay">
        {link.moveError ? (
          <div class="stack">
            <Note tone="danger">{link.moveError}</Note>
            {move ? <div class="row"><Button icon="refresh" busy={`undoMove:${move.config}`} onClick={() => s.undoMove(move.config)}>Go back</Button></div> : null}
          </div>
        ) : <p class="muted">Messages wait until the connections are back. If one does not come back, {name}’s relay runs again as before.</p>}
      </Card>
    )
  }
  if (row.shared || link.kind !== 'local' || !config) return null
  const waiting = s.moveRow(config)
  if (waiting?.state === 'waiting') return <Waiting move={waiting} />
  return (
    <Card title="Move to the shared relay" icon="relay">
      <div class="stack">
        {link.moveError ? <Note tone="danger">{link.moveError}</Note> : null}
        <p class="muted small">
          All bots and connections in one relay. WhatsApp stays linked.
          {link.mode ? '' : ' You set this relay up yourself, so you also stop it yourself.'}
        </p>
        <div class="row">
          {link.mode ? <Button icon="relay" busy="move" onClick={() => s.askMove(config, { id: row.key, name }, true)}>Move {name}…</Button>
            : <Button icon="relay" busy="prepareMove" onClick={() => s.prepareMove(config)}>Prepare move</Button>}
        </div>
      </div>
    </Card>
  )
}

/** A relay the panel did not set up, until its owner stopped it. */
function Waiting({ move }: { move: MoveRow }) {
  const s = useStore()
  return (
    <Card title={`Move ${move.bot} to the shared relay`} icon="relay">
      <div class="stack">
        {move.error ? <Note tone="danger">{move.error}</Note> : null}
        {move.ready ? <Note tone="info">{move.bot}’s relay is stopped. Make sure that nothing starts it again.</Note>
          : <Note tone="warn">Stop {move.bot}’s relay (port {move.port}), and remove whatever starts it, such as a logon task or a script. Then move it here.</Note>}
        <div class="row">
          <Button icon="relay" variant="primary" busy="move" disabled={!move.ready} onClick={() => s.askMove(move.config, { id: move.botId, name: move.bot }, false)}>Move {move.bot}…</Button>
          <Button variant="ghost" busy="cancelMove" onClick={() => s.cancelMove(move.config)}>Do not move</Button>
        </div>
      </div>
    </Card>
  )
}

/** Those that are not on a relay's own page: once stopped, such a relay has none. */
function WaitingMoves({ except }: { except?: RelayRow }) {
  const s = useStore()
  return <>{(s.state.view?.moves ?? []).filter((m) => m.state === 'waiting' && m.config !== except?.configFile).map((m) => <Waiting key={m.config} move={m} />)}</>
}

/** Notes of a move that nobody can read: nothing can be moved, updated or removed until they are away. */
function UnreadableMoves() {
  const s = useStore()
  const files = s.state.view?.unreadableMoves
  if (!files) return null
  return (
    <Card title="Unreadable notes of a move" icon="alert">
      <div class="stack">
        <Note tone="danger">What the shared relay noted about a move is damaged. Until it is set aside, no relay can be moved, updated or removed. Relays that run go on.</Note>
        {files.map((f) => <span key={f} class="mono small">{f}</span>)}
        <div class="row">
          <Button busy="setAside" onClick={() => s.set({ confirmAside: files })}>Set aside…</Button>
        </div>
      </div>
    </Card>
  )
}

export function ConfirmSetAside() {
  const s = useStore()
  if (!s.state.confirmAside) return null
  const half = (s.state.view?.moves ?? []).filter((m) => m.state === 'moving' || m.state === 'undoing')
  return (
    <div class="modal-back" role="presentation">
      <div class="modal" role="alertdialog" aria-modal="true" aria-labelledby="aside-title">
        <h2 id="aside-title">Set the unreadable notes aside?</h2>
        <ul class="list-plain">
          <li>Nothing is deleted. The notes, and logins that belong to no connection, move to a folder of their own.</li>
          <li>A finished move stays as it is, but cannot be undone any more.</li>
          {half.map((m) => <li key={m.config}>{m.bot}’s move did not finish. {m.bot} stays in the shared relay if it is in its settings, and has its own relay again if not.</li>)}
          {half.length ? <li>If it is not certain which login is whose, all logins stay where they are, and a relay that needs one stays stopped.</li> : null}
        </ul>
        <div class="row end">
          <Button variant="ghost" onClick={() => s.set({ confirmAside: null })}>Cancel</Button>
          <Button variant="primary" onClick={() => s.setAsideMoves()}>Set aside</Button>
        </div>
      </div>
    </div>
  )
}

/** The relays that joined the shared one, with the way back. */
function Moved() {
  const s = useStore()
  const moves = (s.state.view?.moves ?? []).filter((m) => m.state === 'moved')
  if (!moves.length) return null
  return (
    <Card title="Moved here" icon="relay">
      <div class="stack">
        {moves.map((m) => (
          <div key={m.config} class="stack">
            <div class="row between">
              <strong>{m.bot}</strong>
              <Button small icon="refresh" busy={`undoMove:${m.config}`} disabled={!!m.undoBlocked} onClick={() => s.set({ confirmUndo: m.config })}>Undo move…</Button>
            </div>
            {m.error ? <Note tone="danger">{m.error}</Note> : null}
            {m.undoBlocked ? <p class="muted small">Undo is not possible now. {m.undoBlocked}</p> : null}
            {m.oldAddress ? (
              <div class="row between">
                <span class="muted small grow" style={{ flexBasis: 0 }}>Chats that were open and scripts still reach it at port {m.port}.</span>
                <Button small busy={`closeOld:${m.config}`} onClick={() => s.closeOldAddress(m.config)}>Close port</Button>
              </div>
            ) : null}
          </div>
        ))}
      </div>
    </Card>
  )
}

export function ConfirmMove() {
  const s = useStore()
  const asked = s.state.confirmMove
  if (!asked) return null
  const { bot, own, notes, creates, error } = asked
  return (
    <div class="modal-back" role="presentation">
      <div class="modal" role="alertdialog" aria-modal="true" aria-labelledby="move-title">
        <h2 id="move-title">Move {bot} to the shared relay?</h2>
        {error ? <Note tone="danger">{error}</Note> : (
          <>
            <ul class="list-plain">
              <li>Its connections, people, groups, history and webhook go along. WhatsApp stays linked.</li>
              <li>{own ? 'Its own relay stops. ' : ''}Messages sent during the move arrive after it.</li>
              <li>If a connection does not come back, {own ? 'its own relay runs again by itself' : 'everything goes back, and you start its own relay again'}.</li>
              <li>You can undo the move on the Relay tab.</li>
            </ul>
            {creates ? <p class="muted small">The shared relay is set up first, to run {creates === 'service' ? 'at logon' : 'inside Orca'}. You can change that later.</p> : null}
            {notes?.map((note) => <Note key={note} tone="warn">{note}</Note>)}
            {notes ? null : <p class="muted small">Checking whether it can move…</p>}
          </>
        )}
        <div class="row end">
          <Button variant="ghost" onClick={() => s.set({ confirmMove: null })}>{error ? 'Close' : 'Cancel'}</Button>
          {error ? null : <Button variant="primary" icon="relay" disabled={!notes} onClick={() => s.move()}>Move {bot}</Button>}
        </div>
      </div>
    </div>
  )
}

export function ConfirmUndoMove() {
  const s = useStore()
  const move = s.moveRow(s.state.confirmUndo)
  if (!move) return null
  return (
    <div class="modal-back" role="presentation">
      <div class="modal" role="alertdialog" aria-modal="true" aria-labelledby="undo-title">
        <h2 id="undo-title">Move {move.bot} back to its own relay?</h2>
        <p>Its connections go back with it, and so do the people, groups and settings changed since the move. {move.own ? 'Its own relay then starts by itself.' : 'You then start its own relay the way you did before.'}</p>
        <div class="row end">
          <Button variant="ghost" onClick={() => s.set({ confirmUndo: null })}>Cancel</Button>
          <Button variant="primary" icon="refresh" onClick={() => s.undoMove()}>Move back</Button>
        </div>
      </div>
    </div>
  )
}

/** The relay's words, with groups by name where it has seen one. */
function named(message: string, row: RelayRow): string {
  const groups = (row.relay?.connectors ?? []).flatMap((c) => c.seenGroups ?? [])
  return groups.reduce((text, g) => (g.name ? text.replace(g.id, g.name) : text), message)
}

/** Parts of the settings file the relay cannot use, in its words, and where to correct them. */
export function SettingsProblems({ row, only }: { row: RelayRow; only?: { section: 'bot' | 'connection'; id: string } }) {
  const all = (row.relay?.problems ?? []).filter((p) => !only || (p.section === only.section && p.id === only.id) || p.section === 'relay')
  if (!all.length) return null
  return (
    <Card title="Settings to correct" icon="alert">
      <div class="stack">
        {all.map((p) => (
          <Note key={`${p.section}:${p.id}:${p.message}`} tone={p.off ? 'danger' : 'warn'}>
            {only ? null : <strong>{p.section === 'relay' ? 'Whole file' : `${capital(p.section)} ${p.id}`}: </strong>}
            {named(p.message, row)}
            {p.off ? <div>This part is off until it is corrected. The others keep working.</div> : null}
          </Note>
        ))}
        <p class="muted small">
          Correct it in {row.configFile ? <span class="mono">{row.configFile}</span> : 'the relay.toml of this relay'}, then restart the relay.
        </p>
      </div>
    </Card>
  )
}

export function InstallCard({ row }: { row: RelayRow | null }) {
  const s = useStore()
  const setup = { ...s.state.view!.setup, ...row?.program }
  const missing = !setup.binary
  const update = (!!setup.binary && !setup.binaryVersion) || !!setup.updateAvailable
  // A linked relay is updated in its own card: here only for a program that is gone.
  if (row ? !row.link.programMissing : !missing && !update) return null
  return (
    <Card title={missing ? 'Install orca-relay' : 'Update orca-relay'} icon="download">
      <div class="stack">
        <p class="muted">
          {row ? `The program that ${s.relayName(row)} runs is missing on this computer. ` : ''}
          {missing
            ? `One click downloads release ${setup.version} from GitHub, checks its SHA-256 and installs it for your user.`
            : `The plugin requires orca-relay v${setup.version} or newer${setup.binaryVersion ? ` (found v${setup.binaryVersion})` : ''}.`}
        </p>
        {setup.canInstall ? (
          <p class="muted small">
            Goes in <span class="mono" style={{ overflowWrap: 'anywhere' }}>{setup.own.folder}</span>
            {setup.own.path.includes('PATH') ? ', which is added to your user PATH.' : <> with a link at <span class="mono">{setup.own.path}</span>.</>}{' '}
            {row ? 'Relays that run now are not touched.' : 'The Relay tab can remove it again.'}
          </p>
        ) : null}
        {setup.canInstall ? (
          <div class="row">
            <Button icon="download" variant="primary" busy="install" onClick={() => s.install(!missing, row?.key)}>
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

function RelayUpgradeCard({ row }: { row: RelayRow }) {
  const s = useStore()
  const built = localBuild(row.relay)
  if (!row.link.upgradeNeeded && !row.link.canUpgrade && !row.link.updateError && !built) return null
  const name = s.relayName(row, true)
  const current = row.relay?.version
  return (
    <Card title="Update relay" icon="download" extra={built ? <span title={built.title}><Pill tone="warn">Local build</Pill></span> : undefined}>
      <div class="stack">
        {built ? (
          <Note tone="warn">
            <strong>Local build, not an official release.</strong>{' '}
            {row.link.canUpgrade
              ? 'To go back to the official release, use Check for update below; it installs the newest verified release even when its version number is the same.'
              : 'To go back to the official release, install it with the program that runs this relay.'}
            {built.path ? <div class="mono small" style={{ overflowWrap: 'anywhere', marginTop: '4px' }}>{built.path}</div> : null}
          </Note>
        ) : null}
        {row.link.updateError ? <Note tone="danger">{row.link.updateError}</Note> : null}
        <p class="muted">
          {row.link.upgradeNeeded
            ? `${name}${current ? ` (v${current})` : ''} needs a compatible build for this panel${row.relay?.bots.some((b) => b.transcription) ? '.' : ', including transcription setup.'}`
            : `${name} is running${current ? ` v${current}` : ''}.`}
        </p>
        {row.link.canUpgrade ? (
          <>
            <div class="row">
              <Button icon="download" busy="checkUpgrade" onClick={() => s.checkRelayUpgrade(row)}>Check for update</Button>
              <ExternalLink href="https://github.com/jonasbpa/orca-messenger-relay/releases">Relay releases</ExternalLink>
            </div>
            {s.canSelectLocalBuild ? (
              <Disclosure icon="terminal" title="Use a local build">
                <div class="stack">
                  <Field label="Executable path" hint="Choose or paste the absolute path to a trusted orca-relay executable on this computer.">
                    <div class="input-row">
                      <TextInput label="Executable path" value={s.state.localBuildPath} mono
                        onInput={(localBuildPath) => s.set({ localBuildPath })} onEnter={() => s.reviewLocalBuild(row)} />
                      <Button small busy="chooseLocalBuild" onClick={() => s.chooseLocalBuild(row)}>Choose…</Button>
                    </div>
                  </Field>
                  <div class="row">
                    <Button busy="reviewLocalBuild" disabled={!s.state.localBuildPath.trim()} onClick={() => s.reviewLocalBuild(row)}>
                      Review local build
                    </Button>
                  </div>
                </div>
              </Disclosure>
            ) : null}
          </>
        ) : (
          <p class="muted small">
            {row.link.kind === 'remote' ? 'Update and restart this relay on its host.'
              : row.link.mode === 'service' ? 'Update the executable used by this bot’s logon service, then restart that service.'
                : 'Update this relay with the installer or process manager that runs it, then restart its instance.'}{' '}
            <ExternalLink href="https://github.com/jonasbpa/orca-messenger-relay/releases">Find a compatible release</ExternalLink>
          </p>
        )}
      </div>
    </Card>
  )
}

export function ConfirmRelayUpgrade() {
  const s = useStore()
  const { relayUpgrade: offer, upgradeFor: relay } = s.state
  if (!offer || !relay) return null
  return (
    <div class="modal-back" role="presentation">
      <div class="modal" role="alertdialog" aria-modal="true" aria-labelledby="upgrade-title">
        <h2 id="upgrade-title">Update {s.relayName(relay)}?</h2>
        <p>
          {relay.shared
            ? `Download verified v${offer.version}, then restart the relay. Messages wait until every bot and connection is back. If one does not come back, the previous version runs again by itself.`
            : `Download verified v${offer.version}, then restart the relay that runs inside Orca. Messages may be delayed while it reconnects. Its settings and data are kept.`}
        </p>
        <div class="row end">
          <Button variant="ghost" onClick={() => s.set({ relayUpgrade: null, upgradeFor: null })}>Cancel</Button>
          <Button variant="primary" icon="download" onClick={() => s.upgradeRelay()}>Update and restart</Button>
        </div>
      </div>
    </div>
  )
}

export function ConfirmLocalRelayBuild() {
  const s = useStore()
  const { localBuild: offer, upgradeFor: relay } = s.state
  if (!offer || !relay) return null
  return (
    <div class="modal-back" role="presentation">
      <div class="modal" role="alertdialog" aria-modal="true" aria-labelledby="local-build-title">
        <h2 id="local-build-title">Use this build for {s.relayName(relay)}?</h2>
        <p>
          Orca will verify and run a copy with your user’s access, then restart this relay.{' '}
          {relay.shared ? 'If a bot or a connection does not come back, the previous version runs again by itself.' : 'Its settings and data are kept.'}
        </p>
        <Facts items={[
          { label: 'Executable', value: <span class="mono" style={{ overflowWrap: 'anywhere' }}>{offer.path}</span> },
          { label: 'SHA-256', value: <span class="mono" style={{ overflowWrap: 'anywhere' }}>{offer.sha256}</span> }
        ]} />
        <label class="row">
          <input type="checkbox" checked={s.state.trustLocalBuild} onChange={(e) => s.set({ trustLocalBuild: e.currentTarget.checked })} />
          I trust this executable
        </label>
        <div class="row end">
          <Button variant="ghost" onClick={() => s.set({ localBuild: null, trustLocalBuild: false, upgradeFor: null })}>Cancel</Button>
          <Button variant="primary" disabled={!s.state.trustLocalBuild} onClick={() => s.useLocalBuild()}>Run and restart</Button>
        </div>
      </div>
    </div>
  )
}

export const MODES: { value: RelayMode; title: string; text: string; icon: string }[] = [
  { value: 'service', title: 'At logon', text: 'Runs as a service. Keeps receiving messages while Orca is closed.', icon: 'power' },
  { value: 'orca', title: 'Inside Orca', text: 'Starts and stops with Orca. Messages wait at WhatsApp meanwhile.', icon: 'bot' }
]

/** The one place to remove the relay: a card like Unlink, with the same danger button. */
function RemoveRelayCard({ row }: { row: RelayRow }) {
  const s = useStore()
  return (
    <Card title="Remove relay" icon="trash">
      <div class="stack">
        {s.removalWaits ? <Note tone="warn">{s.removalWaits}</Note> : null}
        <p class="muted small">
          Stops it and deletes its service, its settings and everything it keeps{row.shared ? ', for every bot. To take out one bot, use the Bots tab' : ''}. You confirm first.
        </p>
        <div class="row">
          <Button icon="trash" variant="danger" disabled={!!s.removalWaits} onClick={() => s.askRemove(row)}>
            Remove {s.relayName(row)}…
          </Button>
        </div>
      </div>
    </Card>
  )
}

/** The one confirmation before a relay goes, with exactly what goes. */
export function ConfirmRemove() {
  const s = useStore()
  const row = s.state.confirmRemove
  if (!row) return null
  const { bots } = s.state.view!
  const name = row.shared ? listed(row.bots.map((id) => nameOf(bots, id))) || 'your bots' : nameOf(bots, row.key)
  const connections = row.relay?.connectors ?? []
  return (
    <div class="modal-back" role="presentation">
      <div class="modal" role="alertdialog" aria-modal="true" aria-labelledby="remove-title">
        <h2 id="remove-title">
          <Icon name="trash" />
          {row.shared ? 'Remove the shared relay?' : `Remove the relay from ${name}?`}
        </h2>
        {row.shared && row.bots.length ? (
          <Note tone="warn">
            {name} {row.bots.length > 1 ? 'lose their' : 'loses its'} relay
            {connections.length ? `, and these connections go: ${listed(connections.map((c) => `${titleOf(c)}${c.account ? ` (${c.account})` : ''}`))}` : ''}.
          </Note>
        ) : null}
        <p>This cannot be undone. It:</p>
        <ul class="list-plain">
          <li>stops the relay and removes its {row.link.mode === 'service' ? 'logon service (scheduled task)' : 'start with Orca'};</li>
          <li>deletes its settings: relay.toml with the Telegram token, allowlists, groups, the webhook URL and signing secret;</li>
          <li>deletes its data: the WhatsApp session (the phone must link again), history, and messages still waiting;</li>
          <li>takes the orca-relay tool away from {name} and forgets the relay in this plugin.</li>
        </ul>
        <KeepWebhook several={row.shared} />
        {s.state.removeError ? <Note tone="danger">{s.state.removeError}</Note> : null}
        <div class="row end">
          <Button variant="ghost" disabled={!!s.state.busy} onClick={() => s.set({ confirmRemove: null })}>
            Cancel
          </Button>
          <Button icon="trash" variant="danger" busy="removeRelay" disabled={s.state.lookingUp && !s.state.keepWebhook} onClick={() => s.removeRelay()}>
            Remove relay
          </Button>
        </div>
      </div>
    </div>
  )
}

/** What a removal does with the webhook automations in Orca: each by its name, and the choice to keep them. */
export function KeepWebhook({ several = false }: { several?: boolean }) {
  const s = useStore()
  const { keepWebhook, lookingUp, removeWebhooks, alsoDelete, busy } = s.state
  const hooks = removeWebhooks ?? []
  const known = hooks.flatMap((w) => (w.state === 'known' ? [w.name ? `“${w.name}”` : 'its webhook automation'] : []))
  const unsure = keepWebhook ? [] : hooks.filter((w) => w.state === 'only' || w.state === 'unknown')
  // Nothing to keep when no webhook is saved.
  if (removeWebhooks && hooks.every((w) => w.state === 'none')) return null
  return (
    <>
      <label class="row">
        <input type="checkbox" checked={keepWebhook} disabled={!!busy} onChange={(e) => s.set({ keepWebhook: e.currentTarget.checked })} />
        {several ? 'Keep webhooks' : 'Keep webhook'}
      </label>
      {lookingUp && !keepWebhook ? <p class="muted small">Looking in Orca for {several ? 'their webhooks' : 'its webhook'}…</p>
        : known.length && !keepWebhook ? <p class="muted small">Also deletes {listed([...new Set(known)])} in Orca, with {known.length > 1 ? 'their' : 'its'} run history.</p>
          : removeWebhooks || keepWebhook ? null
            : <p class="muted small">Also deletes the webhook automation this relay uses in Orca, with its run history.</p>}
      {unsure.map((w) => (
        <Note key={w.botId} tone="warn">
          {w.state === 'only' ? (
            <>
              The saved address does not say which webhook {w.bot} used here. {w.bot} has only one in Orca:
              <label class="row note-action">
                <input type="checkbox" checked={!!alsoDelete[w.hookId]} disabled={!!busy}
                  onChange={(e) => s.set({ alsoDelete: { ...alsoDelete, [w.hookId]: e.currentTarget.checked } })} />
                Delete “{w.name}” too
              </label>
            </>
          ) : `Nothing says which webhook ${w.bot} used here, so none is deleted. Look in Orca for one that is not needed any more.`}
        </Note>
      ))}
    </>
  )
}

/** Stopping the shared relay silences all its bots. */
export function ConfirmStop() {
  const s = useStore()
  const row = s.state.confirmStop
  if (!row) return null
  const names = row.bots.map((id) => nameOf(s.state.view!.bots, id))
  return (
    <div class="modal-back" role="presentation">
      <div class="modal" role="alertdialog" aria-modal="true" aria-labelledby="stop-title">
        <h2 id="stop-title">Stop the relay?</h2>
        <p>{listed(names)} get no messages and cannot answer until you start it again.</p>
        <div class="row end">
          <Button variant="ghost" onClick={() => s.set({ confirmStop: null })}>Cancel</Button>
          <Button variant="primary" icon="stop" onClick={() => s.stop()}>Stop relay</Button>
        </div>
      </div>
    </div>
  )
}

/** Why a relay whose bot Orca does not have was not removed by itself. */
function whyLeft(l: LeftRelay): string {
  if (l.shared) {
    return l.why === 'failed' ? `${l.bot} is not in Orca any more, and taking it out of the shared relay did not finish. ${l.error ?? ''}`
      : `Orca does not list ${l.bot} as a bot of this computer. That list may be incomplete, or the bot may belong to another Orca profile, so it was not taken out of the shared relay by itself.`
  }
  if (l.why === 'failed') return `${l.bot} is not in Orca any more, and removing its relay did not finish. ${l.error ?? ''}`
  if (l.why === 'waiting') {
    return `${l.bot} was deleted in Orca. Its relay was not removed by itself, because messages ${l.sends ? 'are' : 'may be'} waiting in it and stopping it sends them to its webhook.`
  }
  return `Orca does not list ${l.bot} as a bot of this computer. That list may be incomplete, or the bot may belong to another Orca profile, so its relay here was not removed by itself.`
}

/** The relays without a bot. */
export function LeftRelays() {
  const s = useStore()
  return (
    <>
      {(s.state.view?.left ?? []).map((l) => (
        <Card key={l.botId} title={l.shared ? 'Bot not in Orca' : 'Relay without a bot'} icon="trash">
          <div class="stack">
            <Note tone={l.why === 'failed' ? 'danger' : 'warn'}>{whyLeft(l)}</Note>
            <div class="row">
              <Button icon="trash" variant="danger" disabled={!!s.removalWaits} onClick={() => s.askRemoveLeft(l)}>
                {l.shared ? `Remove ${l.bot} from the relay…` : `Remove relay of ${l.bot}…`}
              </Button>
            </div>
          </div>
        </Card>
      ))}
    </>
  )
}

export function ConfirmRemoveLeft() {
  const s = useStore()
  const l = s.leftToRemove
  if (!l) return null
  return (
    <div class="modal-back" role="presentation">
      <div class="modal" role="alertdialog" aria-modal="true" aria-labelledby="remove-left-title">
        <h2 id="remove-left-title">
          <Icon name="trash" />
          {l.shared ? `Remove ${l.bot} from the relay?` : `Remove the relay of ${l.bot}?`}
        </h2>
        {l.shared ? (
          <p>This cannot be undone. On this computer only, it deletes what the shared relay keeps for {l.bot}: its settings, history, and messages still waiting. The relay, its connections and the other bots go on.</p>
        ) : (
          <>
            <p>This cannot be undone. On this computer only, it:</p>
            <ul class="list-plain">
              <li>stops the relay and removes its {l.mode === 'service' ? 'logon service (scheduled task)' : 'start with Orca'};</li>
              <li>deletes its settings and its data, with the WhatsApp session and history{l.sends === undefined ? ', and messages still waiting' : ''}.</li>
            </ul>
          </>
        )}
        <p class="muted small">Nothing changes on other computers, and accounts and webhooks are left as they are: a copy of this bot there keeps working.</p>
        {l.why === 'unlisted' ? <Note tone="warn">If {l.bot} still exists on this computer, such as in another Orca profile, it loses {l.shared ? 'its place in this relay' : 'this relay'}.</Note> : null}
        {l.shared || l.sends === undefined ? null : (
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
            {l.shared ? `Remove ${l.bot}` : 'Remove relay'}
          </Button>
        </div>
      </div>
    </div>
  )
}

function Program({ row }: { row: RelayRow | null }) {
  const s = useStore()
  const setup = { ...s.state.view!.setup, ...row?.program }
  // Half removed, it still offers to finish.
  const removable = !row && setup.own.installed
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

export function ConfirmProgram() {
  const s = useStore()
  const v = s.state.view
  if (!s.state.confirmProgram || !v) return null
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
