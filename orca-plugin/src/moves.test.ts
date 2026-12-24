// Moving a relay of one bot into the shared one when something goes wrong: whatever fails, and
// wherever Orca was closed, the bot ends up in one relay that runs. The relays are stand-ins;
// `real-relay.test.ts` moves real ones.
import { assert, test } from 'orca/testing'
import { fakeRelay } from './fake-relay'
import { fakeSys } from './fake-sys'
import type { Managed } from './local'
import { dropMoved, moveIn, moveOut, setAside, settleMove, type Moved, type MoveTools } from './moves'
import type { RelayMove } from './protocol'
import { RelayError } from './relay'
import { SHARED } from './shown'

const CONFIG = '/home/u/.config/orca-relay/bots/bot-nova/relay.toml'
const DATA = '/home/u/.local/share/orca-relay/bots/bot-nova'
const OLD = '/programs/old/orca-relay'
const NEW = '/programs/new/orca-relay'
const own: Managed = { instance: 'bot-nova', configFile: CONFIG, port: 7781, mode: 'service', stopped: false, binary: OLD, binaryVersion: '0.4.0' }

type Setup = { managed?: Managed | null; entry?: Moved; versions?: Record<string, number | null> }

function scene({ managed = own, entry, versions = { [OLD]: 2, [NEW]: 2 } }: Setup = {}) {
  const sys = fakeSys(fakeRelay().fetch)
  const world = {
    moves: (entry ? { [CONFIG]: entry } : {}) as Record<string, Moved>,
    managed: { [SHARED]: { ...own, instance: 'shared', configFile: '/shared/relay.toml', port: 7790, binary: NEW, binaryVersion: '0.5.0' }, ...(managed && !entry ? { nova: managed } : {}) } as Record<string, Managed>,
    /** What the shared relay knows; null: it does not answer. */
    relay: [] as RelayMove[] | null,
    runs: !!managed && !entry && !managed.stopped,
    steps: [] as string[],
    tools: 0
  }
  const move = (over: Partial<RelayMove> = {}): RelayMove => ({ id: 'm1', bot: 'nova', config: CONFIG, connections: ['whatsapp'], unfinished: false, oldPort: 7781, undoBlocked: null, ...over })
  sys.files.set(OLD, 'old')
  sys.files.set(NEW, 'new')
  sys.files.set('/programs/new/whatsmeow-connector', 'connector')
  sys.run = async (program) => {
    const databaseVersion = program in versions ? versions[program] : versions[NEW]
    return { code: 0, stdout: JSON.stringify({ version: program === OLD ? '0.4.0' : '0.5.0', features: {}, ...(databaseVersion === null ? {} : { databaseVersion }) }), stderr: '' }
  }
  const t: MoveTools = {
    sys, waitMs: 3000,
    moves: async () => world.moves,
    save: async (config, m) => {
      const { [config]: _old, ...rest } = world.moves
      world.moves = m ? { ...rest, [config]: m } : rest
    },
    managed: async () => world.managed,
    saveManaged: async (id, m) => {
      const { [id]: _old, ...rest } = world.managed
      world.managed = m ? { ...rest, [id]: m } : rest
    },
    start: async () => {
      world.steps.push('start')
      world.runs = true
    },
    stop: async () => {
      world.steps.push('stop')
      world.runs = false
    },
    uninstall: async () => void world.steps.push('uninstall'),
    running: async () => (world.runs ? { url: 'http://127.0.0.1:7781', token: 'k', pid: 1, version: '0.4.0', botName: 'Nova', orcaBotId: 'nova', configFile: CONFIG } : undefined),
    relayMoves: async () => world.relay,
    bring: async () => {
      world.steps.push('bring')
      world.relay = [move()]
    },
    back: async () => {
      world.steps.push('back')
      world.relay = []
      return []
    },
    giveTool: () => void world.tools++,
    changed: () => undefined
  }
  return { sys, world, t, move }
}

const nova: Moved = { botId: 'nova', bot: 'Nova', state: 'moving', port: 7781, managed: own }
const refused = (text: string) => new RelayError(`The relay refused: ${text}`, 'conflict', 409)
const lost = () => new RelayError('The relay does not answer at http://127.0.0.1:7790. Is it running?')
const failure = (work: Promise<unknown>) => work.then(() => assert.fail('it went through'), (err: Error) => err.message)

test('the old relay is stopped and its service gone before the shared one takes over', async () => {
  const { world, t } = scene()
  await moveIn(t, CONFIG, nova)
  assert.deepEqual(world.steps, ['stop', 'uninstall', 'bring'])
  assert.deepEqual([world.moves[CONFIG].state, world.managed.nova, world.tools], ['moved', undefined, 1])
})

test('a refused move starts the old relay again, with its service, and says why', async () => {
  const { world, t } = scene()
  t.bring = async () => { throw refused('whatsapp asked to be linked again.') }
  const said = await failure(moveIn(t, CONFIG, nova))
  assert.equal(said, 'Nova’s relay was not moved. whatsapp asked to be linked again. It runs again as before.')
  assert.deepEqual([world.steps, world.runs, world.moves], [['stop', 'uninstall', 'start'], true, {}])
  assert.deepEqual([world.managed.nova.stopped, world.managed.nova.needsServiceInstall, world.managed.nova.binary], [false, false, OLD])
  assert.match(world.managed.nova.moveError!, /linked again/)
})

test('a relay that was stopped stays stopped when its move fails', async () => {
  const { world, t } = scene({ managed: { ...own, stopped: true } })
  t.bring = async () => { throw refused('no.') }
  assert.equal(await failure(moveIn(t, CONFIG, { ...nova, managed: { ...own, stopped: true } })), 'Nova’s relay was not moved. no.')
  assert.deepEqual([world.steps, world.managed.nova.stopped, world.managed.nova.needsServiceInstall], [['uninstall'], true, true])
})

test('one that does not stop is never moved', async () => {
  const { world, t } = scene()
  t.stop = async () => { throw new Error('access denied') }
  assert.match(await failure(moveIn(t, CONFIG, nova)), /was not moved\. access denied\./)
  assert.deepEqual([world.steps, world.runs, world.managed.nova.port, world.moves], [[], true, 7781, {}])
})

test('after an answer that got lost, what the relay did counts', async () => {
  const through = scene()
  through.t.bring = async () => {
    through.world.relay = [through.move()]
    throw lost()
  }
  await moveIn(through.t, CONFIG, nova)
  assert.equal(through.world.moves[CONFIG].state, 'moved')
  const taken = scene()
  taken.t.bring = async () => {
    // Still at it when it is asked, and then it goes back.
    let looks = 0
    taken.t.relayMoves = async () => (++looks < 3 ? [taken.move({ unfinished: true })] : [])
    throw lost()
  }
  assert.match(await failure(moveIn(taken.t, CONFIG, nova)), /runs again as before/)
  assert.ok(taken.world.runs)
})

test('the old relay is not started while the shared one may hold its login', async () => {
  for (const [relay, says] of [[[scene().move({ unfinished: true })], /Press Go back/], [null, /does not answer.*Start the shared relay/]] as const) {
    const { world, t } = scene()
    t.bring = async () => {
      world.relay = relay && [...relay]
      throw relay ? refused('it failed. Going back failed too: the disk is full.') : lost()
    }
    assert.match(await failure(moveIn(t, CONFIG, nova)), says)
    assert.deepEqual([world.runs, world.managed.nova, world.moves[CONFIG].state], [false, undefined, 'moving'])
    assert.match(world.moves[CONFIG].error!, says)
    // Go back, once that is possible.
    if (relay) world.relay = [...relay]
    else world.relay = []
    await settleMove(t, CONFIG, world.moves[CONFIG])
    assert.deepEqual([world.runs, world.managed.nova.port, world.moves], [true, 7781, {}])
  }
})

test('a move Orca was closed in is finished when it went through, and else taken back', async () => {
  const done = scene({ entry: nova })
  done.world.relay = [done.move()]
  await settleMove(done.t, CONFIG, nova)
  assert.deepEqual([done.world.moves[CONFIG].state, done.world.steps], ['moved', []])
  const back = scene({ entry: nova })
  await settleMove(back.t, CONFIG, nova)
  assert.deepEqual([back.world.runs, back.world.moves, back.world.steps], [true, {}, ['start']])
  const undone = scene({ entry: { ...nova, state: 'undoing' } })
  await settleMove(undone.t, CONFIG, { ...nova, state: 'undoing' })
  assert.deepEqual([undone.world.runs, undone.world.managed.nova.moveError], [true, undefined])
  const never = scene({ entry: { ...nova, state: 'undoing' } })
  never.world.relay = [never.move()]
  await settleMove(never.t, CONFIG, { ...nova, state: 'undoing' })
  assert.deepEqual([never.world.moves[CONFIG].state, never.world.runs], ['moved', false])
})

test('an undo gives the old relay a program that can open its data', async () => {
  for (const [old, copies] of [[2, false], [1, true], [null, true]] as const) {
    const { sys, world, t, move } = scene({ entry: { ...nova, state: 'moved' }, versions: { [OLD]: old, [NEW]: 2 } })
    world.relay = [move()]
    assert.deepEqual(await moveOut(t, CONFIG, world.moves[CONFIG]), [])
    const { binary, binaryVersion } = world.managed.nova
    assert.deepEqual([world.runs, world.moves, binary === OLD, binaryVersion], [true, {}, !copies, copies ? '0.5.0' : '0.4.0'])
    if (copies) {
      assert.ok(binary!.startsWith(`${DATA}/programs/moved-`), binary)
      const folder = binary!.slice(0, binary!.lastIndexOf('/') + 1)
      assert.deepEqual([...sys.files.keys()].filter((f) => f.startsWith(folder)).map((f) => f.slice(folder.length)).sort(), ['orca-relay', 'whatsmeow-connector'])
    }
  }
})

test('an undo that is not possible, or refused, changes nothing', async () => {
  const entry: Moved = { ...nova, state: 'moved' }
  const { world, t, move } = scene({ entry })
  world.relay = [move({ undoBlocked: 'Juno also answers on WhatsApp.' })]
  assert.equal(await failure(moveOut(t, CONFIG, entry)), 'Juno also answers on WhatsApp.')
  world.relay = [move()]
  t.back = async () => { throw refused('no.') }
  assert.equal(await failure(moveOut(t, CONFIG, entry)), 'The move was not undone. no.')
  assert.deepEqual([world.moves[CONFIG].state, world.runs, world.steps], ['moved', false, []])
})

test('a relay its owner runs goes back to waiting, and an undo says how to start it', async () => {
  const entry: Moved = { botId: 'nova', bot: 'Nova', state: 'waiting', port: 7781 }
  const { world, t, move } = scene({ entry })
  t.bring = async () => { throw refused('no.') }
  assert.equal(await failure(moveIn(t, CONFIG, entry)), 'Nova’s relay was not moved. no.')
  assert.deepEqual([world.moves[CONFIG].state, world.moves[CONFIG].error], ['waiting', 'Nova’s relay was not moved. no.'])
  world.relay = [move()]
  const [note] = await moveOut(t, CONFIG, { ...entry, state: 'moved' })
  assert.ok(note.includes(CONFIG))
  assert.deepEqual([world.moves, world.steps], [{}, ['back']])
})

test('for a bot that leaves for good, the settings kept for an undo go too', async () => {
  const { sys, world, t } = scene({ entry: { ...nova, state: 'moved' } })
  world.moves['/srv/relay.toml'] = { botId: 'juno', bot: 'Juno', state: 'moved', port: 7799 }
  sys.files.set(`${CONFIG}.moved`, 'token')
  sys.files.set(`${DATA}/programs/x/orca-relay`, 'program')
  assert.deepEqual(await dropMoved(t, 'nova'), [])
  assert.deepEqual([...sys.files.keys()].filter((f) => f.includes('bot-nova')), [])
  assert.deepEqual(Object.keys(world.moves), ['/srv/relay.toml'])
  assert.match((await dropMoved(t))[0], /srv\/relay\.toml\.moved, with its tokens/)
})

test('a relay that is the bot’s own again is never deleted as the rest of a move', async () => {
  const { sys, world, t } = scene({ entry: { ...nova, state: 'moved' } })
  sys.files.set(CONFIG, 'settings')
  sys.files.set(`${DATA}/connectors/whatsapp/session`, 'login')
  assert.deepEqual(await dropMoved(t), [])
  assert.deepEqual([sys.files.get(CONFIG), sys.files.get(`${DATA}/connectors/whatsapp/session`), world.moves], ['settings', 'login', {}])
})

const SHARED_DATA = '/home/u/.local/share/orca-relay/bots/shared'
const SHARED_CONFIG = '/home/u/.config/orca-relay/bots/shared/relay.toml'
const NOTE = `${SHARED_DATA}/moves/m1.json`

test('a move whose notes cannot be read is never taken for one that went back', async () => {
  for (const state of ['moving', 'undoing'] as const) {
    const { sys, world, t } = scene({ entry: { ...nova, state } })
    sys.files.set(NOTE, '')
    assert.match(await failure(settleMove(t, CONFIG, { ...nova, state })), /Press Set aside/)
    assert.deepEqual([world.steps, world.runs, world.moves[CONFIG].state], [[], false, state])
  }
  const { sys, world, t } = scene()
  t.bring = async () => {
    sys.files.set(NOTE, '')
    throw lost()
  }
  assert.match(await failure(moveIn(t, CONFIG, nova)), /Press Set aside/)
  assert.deepEqual([world.runs, world.moves[CONFIG].state], [false, 'moving'])
})

test('setting the notes aside gives a bot its own relay back when the shared one does not have it', async () => {
  const { sys, world, t } = scene({ entry: { ...nova, state: 'undoing' } })
  sys.files.set(NOTE, '')
  sys.files.set(`${CONFIG}.moved`, '[[connector]]\nid = "whatsapp"\n')
  sys.files.set(SHARED_CONFIG, 'version = 2\n[[connection]]\nid = "whatsapp"\nbot = "atlas"\n')
  sys.files.set(`${SHARED_DATA}/connectors/whatsapp/login`, 'of Atlas')
  sys.files.set(`${SHARED_DATA}/connectors/whatsapp-2/login`, 'of Nova')
  assert.match(await setAside(t), /Nova has its own relay again/)
  assert.deepEqual([sys.files.get(`${DATA}/connectors/whatsapp/login`), sys.files.get(`${SHARED_DATA}/connectors/whatsapp/login`)], ['of Nova', 'of Atlas'])
  assert.deepEqual([sys.files.has(CONFIG), sys.files.has(`${CONFIG}.moved`), sys.files.has(NOTE)], [true, false, false])
  assert.deepEqual([world.steps, world.moves, !!world.managed.nova], [['start'], {}, true])
})

test('setting the notes aside leaves a bot in the shared relay when that has it, with its login', async () => {
  const { sys, world, t } = scene({ entry: nova })
  sys.files.set(NOTE, '')
  sys.files.set(CONFIG, '[[connector]]\nid = "whatsapp"\n')
  sys.files.set(SHARED_CONFIG, `version = 2\n[[bot]]\nid = "nova"\nstate_dir = "${DATA}"\n[[connection]]\nid = "whatsapp-2"\nenabled = false\nbot = "nova"\n`)
  sys.files.set(`${DATA}/connectors/whatsapp/login`, 'of Nova')
  assert.match(await setAside(t), /Nova is in the shared relay/)
  assert.deepEqual([sys.files.get(`${SHARED_DATA}/connectors/whatsapp-2/login`), sys.files.has(`${DATA}/connectors/whatsapp/login`)], ['of Nova', false])
  // The old relay cannot start again: both would open the same data.
  assert.deepEqual([sys.files.has(CONFIG), sys.files.has(NOTE), world.steps, world.runs, world.moves[CONFIG].state], [false, false, [], false, 'moved'])
})

test('a login another bot left behind is never given to the bot of an unreadable move', async () => {
  const { sys, world, t } = scene({ entry: { ...nova, state: 'undoing' } })
  sys.files.set(NOTE, '')
  sys.files.set(`${CONFIG}.moved`, '[[connector]]\nid = "whatsapp"\n')
  sys.files.set(SHARED_CONFIG, 'version = 2\n')
  const logins = [[`${SHARED_DATA}/connectors/whatsapp/login`, 'of Atlas'], [`${SHARED_DATA}/connectors/whatsapp-2/login`, 'of Nova']]
  for (const [file, text] of logins) sys.files.set(file, text)
  const said = await setAside(t)
  for (const name of ['whatsapp', 'whatsapp-2']) assert.ok(said.includes(`${SHARED_DATA}/connectors/${name}`), said)
  assert.deepEqual([...sys.files].filter(([f]) => f.includes('/connectors/')), logins)
  assert.deepEqual([world.steps, world.moves, world.managed.nova.stopped, sys.files.has(CONFIG), sys.files.has(NOTE)], [[], {}, true, true, false])
  assert.match(world.managed.nova.moveError!, /not certain which login/)
})

test('two unreadable moves never swap their logins', async () => {
  const { sys, world, t } = scene({ entry: { ...nova, state: 'undoing' } })
  const junoConfig = CONFIG.replace('nova', 'juno')
  world.moves[junoConfig] = { ...nova, botId: 'juno', bot: 'Juno', state: 'undoing', port: 7782, managed: { ...own, instance: 'bot-juno', configFile: junoConfig, port: 7782 } }
  sys.files.set(NOTE, '')
  sys.files.set(NOTE.replace('m1', 'm2'), '')
  for (const config of [CONFIG, junoConfig]) sys.files.set(`${config}.moved`, '[[connector]]\nid = "whatsapp"\n')
  sys.files.set(SHARED_CONFIG, 'version = 2\n')
  // One is back already, so only one folder is left: whose it is cannot be told.
  const logins = [[`${SHARED_DATA}/connectors/whatsapp-2/login`, 'of Juno']]
  for (const [file, text] of logins) sys.files.set(file, text)
  assert.match(await setAside(t), /which login is Nova’s.*which login is Juno’s/)
  assert.deepEqual([...sys.files].filter(([f]) => f.includes('/connectors/')), logins)
  assert.deepEqual([world.steps, world.moves, world.managed.nova.stopped, world.managed.juno.stopped], [[], {}, true, true])
})

test('nothing is set aside while the settings of the shared relay cannot be read', async () => {
  const { sys, t } = scene({ entry: nova })
  sys.files.set(NOTE, '')
  sys.files.set(SHARED_CONFIG, 'version = = 2')
  sys.files.set(`${SHARED_DATA}/connectors/whatsapp-2/login`, 'of Nova')
  const before = [...sys.files]
  assert.match(await failure(setAside(t)), /nothing was changed/)
  assert.deepEqual([...sys.files], before)
})
