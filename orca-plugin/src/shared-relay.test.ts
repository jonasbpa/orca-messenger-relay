// The relay for several bots, as the panel looks after it: made with the first bot, bots added and
// taken out while it runs, bots deleted in Orca, its removal, and an update that can go back. The
// machine, Orca and the relay are stand-ins; `real-relay.test.ts` does the same with a real one.
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { afterEach, assert, mockHost, test } from 'orca/testing'
import { ADMIN, relayInfo, telegram } from './fake-relay'
import { fakeSys } from './fake-sys'
import type { Connector, ShownRelay, View } from './protocol'
import { changeShared, moveRecord, readShared, writeShared } from './local'
import { storageOf } from './own-relay'
import { SHARED } from './shown'
import { mountStrict } from './strict-host'
import * as main from './worker'

const NOVA = { id: 'bot-1', name: 'Nova' }
const JUNO = { id: 'bot-2', name: 'Juno' }
const PROGRAM = '/home/u/.local/share/orca-relay/bin/orca-relay'
const CLI = '/opt/orca/bin/orca'
const CONFIG = '/home/u/.config/orca-relay/bots/shared/relay.toml'
const DATA = '/home/u/.local/share/orca-relay/bots/shared'
const RECORD = `${DATA}/panel.json`
const home = (bot: { name: string }) => `/home/u/.orca/bots/${bot.name.toLowerCase()}`
const hookOf = (bot: { name: string }) => `wh_${bot.name.padEnd(16, '0')}`

let stop: (() => Promise<void>) | undefined
const { updateWaitMs, answerMs, now } = main.deps
afterEach(async () => {
  await stop?.()
  stop = undefined
  Object.assign(main.deps, { updateWaitMs, answerMs, now })
})

type Options = { bots?: typeof NOVA[]; inRelay?: typeof NOVA[]; mode?: 'orca' | 'service' }

/** `inRelay`: the bots of a relay for several that is there and runs; without it there is none. */
async function scene({ bots = [NOVA, JUNO], inRelay, mode = 'orca' }: Options = {}) {
  /** What the relay does, and what goes wrong with a version of it. */
  const world = {
    bots: [] as typeof NOVA[],
    connections: [] as Connector[],
    running: null as { program: string; pid: number } | null,
    alive: new Set<number>(),
    /** The version each program says, by a part of its path; the last that fits. */
    versions: [['', '0.3.0']] as [string, string][],
    databaseVersions: {} as Record<string, number>,
    /** Versions that never answer, and connections that do not come up with a version. */
    silent: new Set<string>(),
    lost: new Map<string, string>(),
    /** Versions that switch a part of the settings off. */
    refuses: new Set<string>(),
    removeFails: '',
    calls: [] as string[],
    services: [] as string[],
    tools: new Map<string, string>(),
    listed: [...bots],
    folders: [...bots],
    hooks: bots.map((b) => ({ hookId: hookOf(b), botId: b.id, automationId: `auto-${b.id}`, automationName: `${b.name} inbox`, deletesAutomation: true }))
  }
  const versionOf = (program: string) => world.versions.filter(([part]) => program.includes(part)).at(-1)![1]
  const port = () => Number(/listen = "127\.0\.0\.1:(\d+)"/.exec(sys.files.get(CONFIG) ?? '')?.[1])
  const write = (at = port()) => sys.files.set(CONFIG, ['version = 2', `state_dir = "${DATA}"`, '', '[api]', `listen = "127.0.0.1:${at}"`,
    ...world.bots.flatMap((b) => ['', '[[bot]]', `id = "${b.id}"`, `name = "${b.name}"`, '[bot.webhook]', `url = "https://connector.orca.dev/hooks/${hookOf(b)}/invented"`]), ''].join('\n'))
  const discover = () => {
    if (!world.running || world.silent.has(versionOf(world.running.program))) return
    sys.files.set('/disc/shared.json', JSON.stringify({
      url: `http://127.0.0.1:${port()}`, token: ADMIN, pid: world.running.pid, version: versionOf(world.running.program), configFile: CONFIG,
      bots: world.bots.map((b) => ({ ...b, token: 'k' }))
    }))
  }
  let pids = 100
  const begin = (program: string) => {
    const pid = ++pids
    world.running = { program, pid }
    world.alive.add(pid)
    // The databases take the form of the program that opens them.
    const version = world.databaseVersions[versionOf(program)]
    for (const [file, text] of sys.files) if (file.startsWith(DATA) && file.endsWith('.db') && !file.includes('/before-update/')) sys.files.set(file, `${text.split(' ')[0]} v${version ?? '?'}`)
    discover()
    return pid
  }
  const end = () => {
    if (world.running) world.alive.delete(world.running.pid)
    world.running = null
    sys.files.delete('/disc/shared.json')
  }
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status })
  const sys = fakeSys(async (url, init = {}) => {
    const { pathname } = new URL(url)
    const method = init.method ?? 'GET'
    if (!world.running) throw new TypeError('fetch failed')
    if (pathname === '/healthz') return json({ ok: true })
    if (method !== 'GET') world.calls.push(`${method} ${pathname}${init.body ? ` ${String(init.body)}` : ''}`)
    const version = versionOf(world.running.program)
    if (pathname === '/v1/connectors') {
      const { botName: _one, settings, webhook, pending, ...info } = relayInfo()
      return json({
        ok: true, ...info, version, problems: [],
        connectors: world.connections.map((c) => (world.lost.get(version) === c.id ? { ...c, state: 'stopped' } : c)),
        bots: world.bots.map((b) => ({ ...b, running: true, problem: null, held: false, channels: {}, settings, pending, webhook: { ...webhook, configured: true, orcaHookId: hookOf(b) }, transcription: { enabled: null, ready: false } }))
      })
    }
    if (pathname === '/v1/bots' && method === 'POST') {
      const { id, name } = JSON.parse(String(init.body)) as typeof NOVA
      world.bots.push({ id, name })
      sys.files.set(`${DATA}/bots/${id}/relay.db`, 'messages')
      write()
      discover()
      return json({ ok: true, restarting: false })
    }
    const one = /^\/v1\/bots\/([^/]+)$/.exec(pathname)?.[1]
    if (one && method === 'DELETE') {
      if (world.removeFails) return json({ ok: false, error: world.removeFails }, 500)
      world.bots = world.bots.filter((b) => b.id !== one)
      write()
      discover()
      return json({ ok: true, restarting: false, folder: `/home/u/.local/share/orca-relay/bots/${one}` })
    }
    if (pathname === '/v1/shutdown') {
      end()
      return json({ ok: true })
    }
    return json({ ok: false, error: 'not found' }, 404)
  })
  sys.files.set(PROGRAM, 'program')
  sys.files.set(CLI, 'cli')
  sys.env.ORCA_CLI_COMMAND = CLI
  for (const b of bots) sys.files.set(`${home(b)}/bot.json`, JSON.stringify(b))
  sys.alive = (pid) => world.alive.has(pid)
  const { copy } = sys
  sys.copy = async (from, to) => (from.endsWith('.db') && sys.files.has(from) ? void sys.files.set(to, sys.files.get(from)!) : copy(from, to))
  const run = sys.run
  const answer = (result: unknown) => ({ code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: '' })
  sys.run = async (program, args, timeout, env) => {
    const arg = (name: string) => args[args.indexOf(name) + 1]
    if (program === CLI) {
      if (args[0] === 'bot' && args[1] === 'list') return answer({ bots: world.listed, unreachable: [] })
      if (args[0] === 'webhooks') return answer({ hooks: world.hooks.filter((h) => h.botId === arg('--bot')) })
      if (args[0] === 'automations') {
        world.hooks = world.hooks.filter((h) => h.automationId !== arg('--id'))
        return answer({ removed: true })
      }
      if (args[2] === 'add') world.tools.set(arg('--bot'), args[3])
      else if (args[2] === 'rm') world.tools.delete(arg('--bot'))
      else return answer({ own: world.tools.has(arg('--bot')) ? [{ name: 'orca-relay', detail: world.tools.get(arg('--bot')) }] : [] })
      return answer({})
    }
    if (args[0] === 'paths') {
      const version = versionOf(program)
      return { code: 0, stdout: JSON.stringify({ version, features: { transcriptionSetup: true, mcpExactBot: true, severalBots: true }, ...(world.databaseVersions[version] ? { databaseVersion: world.databaseVersions[version] } : {}) }), stderr: '' }
    }
    if (args[0] === 'init') {
      assert.ok(args.includes('--shared') && arg('--path') === CONFIG && arg('--state-dir') === DATA, args.join(' '))
      write(Number(arg('--listen').split(':')[1]))
      return { code: 0, stdout: '', stderr: '' }
    }
    if (args.includes('check')) {
      if (!sys.files.has(CONFIG)) return { code: 1, stdout: '', stderr: 'no file' }
      const refused = world.refuses.has(versionOf(program)) ? [{ section: 'connection', id: 'telegram', message: 'its token is not usable', off: true }] : []
      return { code: 0, stdout: JSON.stringify({
        stateDir: DATA, database: `${DATA}/connections.db`, api: { listen: `127.0.0.1:${port()}` }, problems: refused,
        bots: world.bots.map((b) => ({ id: b.id, database: `${DATA}/bots/${b.id}/relay.db` }))
      }), stderr: '' }
    }
    if (args.includes('service')) {
      const what = args.at(-1)!
      world.services.push(`${what} ${arg('--instance')}`)
      if (what === 'start') begin(program)
      if (what === 'stop' || what === 'uninstall') end()
      return { code: 0, stdout: '', stderr: '' }
    }
    return run(program, args, timeout, env)
  }
  sys.onStart = (child) => {
    child.pid = begin(child.args[0])
    const { pid } = child
    child.onExit(() => { if (world.running?.pid === pid) end() })
  }
  Object.assign(main.deps, {
    sys, version: '0.3.0', localWaitMs: 1000, updateWaitMs: 2000, statusEveryMs: 0, botsEveryMs: 0,
    restartWait: { firstDelayMs: 0, stepMs: 1, totalMs: 200 }
  })
  if (inRelay) {
    world.bots = [...inRelay]
    world.connections = [telegram({ bot: inRelay[0].id, routes: [] })]
    write(7790)
    sys.files.set(`${DATA}/connections.db`, 'connections')
    for (const b of inRelay) sys.files.set(`${DATA}/bots/${b.id}/relay.db`, 'messages')
    sys.files.set(RECORD, JSON.stringify({ port: 7790, mode, stopped: false, binary: PROGRAM, binaryVersion: '0.3.0' }))
    if (mode === 'service') begin(PROGRAM)
  }
  const host = mockHost({
    results: {
      'workspace.readContext': null,
      'workspace.list': () => ({ workspaces: world.folders.map((b) => ({ id: `folder:${b.id}`, kind: 'folder', name: b.name, path: home(b), branch: null, hostId: 'local' })), truncated: false }),
      'statusBar.update': { ok: true }
    }
  } as Parameters<typeof mockHost>[0])
  const open = async () => {
    const worker = await mountStrict(main, { host })
    stop = () => worker.deactivate()
    // What starts inside Orca starts with the worker.
    await until(() => !!world.running || !sys.files.has(RECORD) || !!JSON.parse(sys.files.get(RECORD)!).stopped)
    return worker
  }
  const record = () => JSON.parse(sys.files.get(RECORD) ?? 'null') as Record<string, unknown> | null
  return { world, sys, host, open, begin, end, record, worker: await open() }
}

async function until(ok: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !ok(); i++) await new Promise((r) => setTimeout(r, 5))
  assert.ok(ok(), 'waited for nothing')
}

const shared = (view: View) => view.relays.find((r) => r.key === SHARED)
/** What the confirmation showed of the relay with both bots. */
const BOTH: ShownRelay = { bots: [NOVA.id, JUNO.id], connections: ['telegram'], configFile: CONFIG }

test('the first bot makes the relay for several, the next ones join it while it runs', async () => {
  const s = await scene()
  const view = await s.worker.request('relay.create', { botId: NOVA.id, mode: 'service' })
  assert.deepEqual(shared(view)?.bots, [NOVA.id])
  assert.equal(shared(view)?.link.mode, 'service')
  assert.deepEqual(s.world.services.filter((x) => !x.startsWith('uninstall')), ['install shared', 'start shared'])
  const { pid } = s.world.running!
  // How it runs was chosen with the first one.
  const both = await s.worker.request('relay.create', { botId: JUNO.id, mode: 'orca' })
  assert.deepEqual(shared(both)?.bots, [NOVA.id, JUNO.id])
  assert.equal(shared(both)?.link.mode, 'service')
  assert.equal(both.relays.length, 1)
  assert.equal(s.world.running!.pid, pid, 'the relay was not started again')
  assert.deepEqual(s.world.calls, [NOVA, JUNO].map((b) => `POST /v1/bots ${JSON.stringify({ ...b, sendDirs: [`${home(b)}/outbox`] })}`))
  await until(() => s.world.tools.size === 2)
  assert.equal(s.world.tools.get(JUNO.id), `"${PROGRAM}" mcp --bot ${JUNO.id}`)
  await assert.rejects(s.worker.request('relay.create', { botId: JUNO.id, mode: 'service' }), /already has a relay/)
  assert.deepEqual(s.host.data().storage.managed ?? {}, {}, 'its record is not in the storage of one profile')
  assert.deepEqual([s.record()?.mode, s.record()?.binary, s.record()?.fresh], ['service', PROGRAM, undefined])
})

test('two bots set up at the same time end up in one relay', async () => {
  const s = await scene()
  await Promise.all([NOVA, JUNO].map((b) => s.worker.request('relay.create', { botId: b.id, mode: 'orca' })))
  const view = await s.worker.request('relay.view')
  assert.deepEqual(view.relays.map((r) => [r.key, r.bots]), [[SHARED, [NOVA.id, JUNO.id]]])
  assert.equal(s.sys.children.length, 1)
})

test('a first start that failed is gone on with, also with another way to run', async () => {
  const s = await scene()
  s.world.silent.add('0.3.0')
  await assert.rejects(s.worker.request('relay.create', { botId: NOVA.id, mode: 'service' }), /did not answer/)
  s.end()
  s.world.silent.clear()
  const view = await s.worker.request('relay.create', { botId: NOVA.id, mode: 'orca' })
  assert.deepEqual([shared(view)?.bots, shared(view)?.link.mode, shared(view)?.link.serviceLeft], [[NOVA.id], 'orca', true])
  assert.equal(s.record()?.port, Number(new URL(shared(view)!.link.url).port), 'on the port it was given at first')
})

test('a relay the owner stopped is not started by adding a bot', async () => {
  const s = await scene({ inRelay: [NOVA] })
  await s.worker.request('relay.stop', { relay: SHARED })
  assert.equal(s.world.running, null)
  const view = await s.worker.request('relay.view')
  assert.deepEqual([shared(view)?.bots, shared(view)?.link.running, shared(view)?.link.stopped], [[NOVA.id], false, true], 'its bots are known from its settings')
  await assert.rejects(s.worker.request('relay.create', { botId: JUNO.id, mode: 'orca' }), /shared relay is stopped/)
  await s.worker.request('relay.start', { relay: SHARED })
  assert.deepEqual(shared(await s.worker.request('relay.create', { botId: JUNO.id, mode: 'orca' }))?.bots, [NOVA.id, JUNO.id])
})

test('a bot is taken out with its webhook, tool and data; the relay and the others go on', async () => {
  const s = await scene({ inRelay: [NOVA, JUNO] })
  await until(() => !!s.world.running)
  s.world.tools.set(JUNO.id, `"${PROGRAM}" mcp --bot ${JUNO.id}`)
  s.sys.files.set(`/home/u/.local/share/orca-relay/bots/${JUNO.id}/relay.db`, 'messages')
  const { pid } = s.world.running!
  await assert.rejects(s.worker.request('relay.removeBot', { botId: JUNO.id, keepWebhook: false, expectedHookId: hookOf(NOVA) }), /webhook changed since/)
  assert.deepEqual(s.world.calls, [])
  const view = await s.worker.request('relay.removeBot', { botId: JUNO.id, keepWebhook: false, expectedHookId: hookOf(JUNO) })
  assert.equal(view.notice, undefined)
  assert.deepEqual(shared(view)?.bots, [NOVA.id])
  assert.deepEqual(s.world.hooks.map((h) => h.botId), [NOVA.id])
  assert.ok(!s.world.tools.has(JUNO.id))
  assert.ok(![...s.sys.files.keys()].some((f) => f.startsWith(`/home/u/.local/share/orca-relay/bots/${JUNO.id}/`)))
  assert.equal(s.world.running!.pid, pid)
  // The last one leaves an empty relay, which a bot can join again.
  await s.worker.request('relay.removeBot', { botId: NOVA.id, keepWebhook: true })
  assert.deepEqual(s.world.hooks.map((h) => h.botId), [NOVA.id])
  assert.deepEqual(shared(await s.worker.request('relay.view'))?.bots, [])
  assert.deepEqual(shared(await s.worker.request('relay.create', { botId: JUNO.id, mode: 'orca' }))?.bots, [JUNO.id])
})

test('a bot deleted in Orca is dropped at the second look; the relay is never stopped for it', async () => {
  const s = await scene({ inRelay: [NOVA, JUNO], mode: 'service' })
  const { pid } = s.world.running!
  let clock = 1_000_000
  main.deps.now = () => clock
  await main.checkBots()
  s.world.listed = [NOVA]
  s.world.folders = [NOVA]
  await s.sys.remove(home(JUNO))
  s.world.removeFails = 'the disk is full'
  for (let look = 0; look < 2; look++) {
    assert.deepEqual(s.world.bots.map((b) => b.id), [NOVA.id, JUNO.id], 'one look is not enough')
    clock += 300000
    await main.checkBots()
  }
  // What went wrong is said, and by itself it is not tried again.
  const left = (await s.worker.request('relay.view')).left
  assert.deepEqual(left?.map((l) => [l.botId, l.bot, l.why, l.shared]), [[JUNO.id, 'Juno', 'failed', true]])
  assert.match(left![0].error!, /disk is full/)
  clock += 300000
  await main.checkBots()
  assert.equal(s.world.calls.length, 1)
  s.world.removeFails = ''
  const view = await s.worker.request('relay.removeLeft', { botId: JUNO.id })
  assert.deepEqual([shared(view)?.bots, view.left], [[NOVA.id], undefined])
  assert.deepEqual([s.world.running?.pid, s.world.services], [pid, []])
  assert.equal(s.world.hooks.length, 2, 'another copy of the bot may use its webhook')
  assert.equal(s.record()?.cleanup, undefined)
})

test('with the relay stopped a deleted bot waits for its next start', async () => {
  const s = await scene({ inRelay: [NOVA, JUNO] })
  await s.worker.request('relay.stop', { relay: SHARED })
  let clock = 1_000_000
  main.deps.now = () => clock
  await main.checkBots()
  s.world.listed = [NOVA]
  s.world.folders = [NOVA]
  await s.sys.remove(home(JUNO))
  for (let look = 0; look < 3; look++) {
    clock += 300000
    await main.checkBots()
  }
  assert.equal(s.world.running, null)
  assert.deepEqual(s.world.bots.map((b) => b.id), [NOVA.id, JUNO.id])
  await s.worker.request('relay.start', { relay: SHARED })
  clock += 300000
  await main.checkBots()
  assert.deepEqual(s.world.bots.map((b) => b.id), [NOVA.id])
  assert.ok(s.world.running)
})

test('removing the relay for several names every webhook, and takes all of it', async () => {
  const s = await scene({ inRelay: [NOVA, JUNO], mode: 'service' })
  for (const b of [NOVA, JUNO]) s.world.tools.set(b.id, `"${PROGRAM}" mcp --bot ${b.id}`)
  s.sys.files.set('/home/u/.local/share/orca-relay/bots/other/relay.db', 'another relay')
  await assert.rejects(s.worker.request('relay.removeRelay', { relay: SHARED, keepWebhook: false, expectedHookIds: [hookOf(NOVA)], seen: BOTH }), /webhook/)
  assert.ok(s.world.running)
  await assert.rejects(s.worker.request('relay.unlink', { relay: SHARED }), /one by one/)
  const view = await s.worker.request('relay.removeRelay', { relay: SHARED, keepWebhook: false, expectedHookIds: [hookOf(NOVA), hookOf(JUNO)], seen: BOTH })
  assert.deepEqual([view.relays, view.notice, s.world.hooks, s.world.tools.size, s.world.running], [[], undefined, [], 0, null])
  assert.ok(s.world.services.includes('uninstall shared'))
  assert.deepEqual([...s.sys.files.keys()].filter((f) => f.startsWith(DATA) || f === CONFIG), [])
  assert.ok(s.sys.files.has('/home/u/.local/share/orca-relay/bots/other/relay.db'))
})

type Scene = Awaited<ReturnType<typeof scene>>
/** Every file of the relay for several, without what only says how it runs. */
const kept = (s: Scene) => [...s.sys.files].filter(([f]) => f === CONFIG || (f.startsWith(DATA) && f !== RECORD)).map(([f, text]) => `${f} ${text}`)
const OLD = '/home/u/.config/orca-relay/bots/bot-1/relay.toml'
/** What the relay notes of a move. */
const moveNote = (stage: string) => ({ id: 'm1', stage, bot: { ...NOVA, comes: true }, config: OLD, connections: [{ old: 'whatsapp', new: 'whatsapp-2' }], copied: true })
const removals = (s: Scene) => [
  () => s.worker.request('relay.removeRelay', { relay: SHARED, keepWebhook: true, seen: BOTH }),
  () => s.worker.request('relay.removeBot', { botId: JUNO.id, keepWebhook: true })
]

test('nothing is removed while a move or an undo has not finished, whoever noted it', async () => {
  const half = (state: string) => (s: Scene) => storageOf({ whole: s.worker } as never).set('moves', { [OLD]: { botId: NOVA.id, bot: 'Nova', state, port: 7781 } } as never)
  const noted = (stage: string) => (s: Scene) => void s.sys.files.set(`${DATA}/moves/m1.json`, JSON.stringify(moveNote(stage)))
  for (const begun of [half('moving'), half('undoing'), noted('going'), noted('back')]) {
    const s = await scene({ inRelay: [NOVA, JUNO] })
    await begun(s)
    const before = kept(s)
    for (const remove of removals(s)) await assert.rejects(remove(), /move of Nova’s relay has not finished/)
    assert.deepEqual([kept(s), s.world.calls, !!s.world.running], [before, [], true])
    await stop?.()
  }
  // One that is finished holds nothing back.
  const s = await scene({ inRelay: [NOVA, JUNO] })
  await noted('here')(s)
  await removals(s)[0]()
  assert.deepEqual(kept(s), [])
})

test('the notes of a move are read as the relay reads them', async () => {
  const cases = JSON.parse(await readFile(fileURLToPath(new URL('../../crates/relay-server/tests/move-records.json', import.meta.url)), 'utf8')) as { name: string; readable: boolean; record?: unknown; text?: string }[]
  assert.ok(cases.length > 10)
  for (const c of cases) assert.equal(!!moveRecord(c.text ?? JSON.stringify(c.record), 'm1'), c.readable, c.name)
})

test('notes of a move that nobody can read are set aside in the panel, and then everything goes on', async () => {
  const s = await scene({ inRelay: [NOVA, JUNO] })
  const file = `${DATA}/moves/m1.json`
  s.sys.files.set(file, '')
  s.sys.files.set(`${DATA}/connectors/telegram/session`, 'in use')
  s.sys.files.set(`${DATA}/connectors/whatsapp-2/session`, 'whose?')
  const settings = s.sys.files.get(CONFIG)!
  s.sys.files.set(CONFIG, `${settings}\n[[connection]]\nid = "telegram"\nbot = "${NOVA.id}"\n`)
  const before = kept(s)
  for (const remove of removals(s)) await assert.rejects(remove(), /cannot be read.*Press Set aside on the Relay tab/)
  assert.deepEqual(kept(s), before)
  const { unreadableMoves } = await s.worker.request('relay.view')
  assert.deepEqual(unreadableMoves, [file])
  await assert.rejects(s.worker.request('relay.setAsideMoves', { files: [`${DATA}/moves/other.json`] }), /not as the confirmation showed/)
  // A copy that can be read is as good as the record.
  s.sys.files.set(`${file}.copy`, JSON.stringify(moveNote('here')))
  assert.equal((await s.worker.request('relay.view')).unreadableMoves, undefined)
  s.sys.files.set(`${file}.copy`, '{')
  const after = await s.worker.request('relay.setAsideMoves', { files: [file] })
  assert.equal(after.unreadableMoves, undefined)
  const aside = [...s.sys.files].filter(([f]) => f.includes('/moves-set-aside/'))
  assert.deepEqual(aside.map(([f, text]) => [f.split('/').slice(8).join('/'), text]).sort(), [['connectors/whatsapp-2/session', 'whose?'], ['m1.json', ''], ['m1.json.copy', '{']])
  assert.match(after.notice!, /Nothing was deleted/)
  assert.equal(s.sys.files.get(`${DATA}/connectors/telegram/session`), 'in use')
  await removals(s)[1]()
  await s.worker.request('relay.removeRelay', { relay: SHARED, keepWebhook: true, seen: { ...BOTH, bots: [NOVA.id] } })
  assert.deepEqual(kept(s), [])
  assert.equal([...s.sys.files.keys()].filter((f) => f.includes('/moves-set-aside/')).length, 3)
})

test('unreadable notes without any shared relay hold back no other relay for good', async () => {
  const s = await scene()
  const file = `${DATA}/moves/m1.json`
  s.sys.files.set(file, 'x')
  await s.worker.request('relay.setAsideMoves', { files: [file] })
  assert.deepEqual([...s.sys.files.keys()].filter((f) => f.startsWith(DATA)), [])
})

test('a move that begins while the relay stops keeps its files', async () => {
  const s = await scene({ inRelay: [NOVA, JUNO], mode: 'service' })
  const { run } = s.sys
  s.sys.run = async (program, args, ...rest) => {
    if (args.includes('service') && args.at(-1) === 'stop') s.sys.files.set(`${DATA}/moves/m1.json`, JSON.stringify(moveNote('going')))
    return run(program, args, ...rest)
  }
  const before = kept(s)
  await assert.rejects(removals(s)[0](), /has not finished/)
  assert.deepEqual(kept(s).slice(0, before.length), before)
  assert.ok(s.record())
})

test('while a bot is being added, no other relay is removed', async () => {
  const lyra = { id: 'bot-3', name: 'Lyra' }
  const s = await scene({ bots: [NOVA, JUNO, lyra], inRelay: [NOVA] })
  const own = '/home/u/.config/orca-relay/bots/bot-juno'
  s.sys.files.set(`${own}/relay.toml`, 'settings')
  await storageOf({ whole: s.worker } as never).set('managed', { [JUNO.id]: { instance: 'bot-juno', configFile: `${own}/relay.toml`, port: 7795, mode: 'orca', stopped: true } } as never)
  let go = () => {}
  const held = new Promise<void>((r) => { go = r })
  const { fetch } = s.sys
  s.sys.fetch = async (url, init) => {
    if (init?.method === 'POST' && url.endsWith('/v1/bots')) await held
    return fetch(url, init)
  }
  const adding = s.worker.request('relay.create', { botId: lyra.id, mode: 'orca' })
  await new Promise((r) => setTimeout(r, 50))
  await assert.rejects(s.worker.request('relay.removeRelay', { relay: JUNO.id, keepWebhook: true }), /being set up, moved or removed/)
  assert.ok(s.sys.files.has(`${own}/relay.toml`))
  go()
  assert.deepEqual(shared(await adding)?.bots, [NOVA.id, lyra.id])
})

test('what was confirmed for another relay, or for this one as it was, is refused', async () => {
  const s = await scene({ inRelay: [NOVA, JUNO] })
  const before = kept(s)
  const remove = (seen?: ShownRelay) => s.worker.request('relay.removeRelay', { relay: SHARED, keepWebhook: true, ...(seen ? { seen } : {}) })
  for (const seen of [undefined, { ...BOTH, bots: [NOVA.id] }, { ...BOTH, configFile: OLD }, { ...BOTH, connections: ['whatsapp'] }]) {
    await assert.rejects(remove(seen), /nothing was changed/)
  }
  await assert.rejects(s.worker.request('relay.stop', { relay: SHARED, seen: { bots: [NOVA.id] } }), /nothing was changed/)
  assert.deepEqual([kept(s), !!s.world.running], [before, true])
  assert.deepEqual((await remove(BOTH)).relays, [])
})

test('a file in use holds the removal up, not back: the next one finishes, and no bot returns', async () => {
  for (const held of [CONFIG, `${DATA}/logs`, `${DATA}/bots`]) {
    const s = await scene({ inRelay: [NOVA, JUNO] })
    s.sys.files.set(`${DATA}/logs/relay.log`, 'log')
    const { remove } = s.sys
    let locked = true
    s.sys.remove = async (path) => {
      // As Windows does it: the rest of a folder goes, the file in use stays.
      const within = [...s.sys.files].filter(([f]) => f === held || f.startsWith(`${held}/`))
      if (!locked || !within.length || !(held === path || held.startsWith(`${path}/`))) return remove(path)
      await remove(path)
      const [file, text] = within[0]
      s.sys.files.set(file, text)
      throw Object.assign(new Error(`EBUSY: resource busy or locked, unlink '${file}'`), { code: 'EBUSY', path: file })
    }
    await assert.rejects(removals(s)[0](), /in use/)
    assert.ok(s.record()?.removal, held)
    // Halfway, it is still there to be removed, and is not taken for a new one.
    const view = await s.worker.request('relay.view')
    assert.equal(shared(view)?.link.mode, 'orca', held)
    await assert.rejects(s.worker.request('relay.create', { botId: NOVA.id, mode: 'orca' }), /did not finish|already has/)
    if (!s.sys.files.has(CONFIG)) await assert.rejects(s.worker.request('relay.start', { relay: SHARED }), /settings are deleted/)
    locked = false
    const row = shared(await s.worker.request('relay.view'))!
    assert.deepEqual((await s.worker.request('relay.removeRelay', { relay: SHARED, keepWebhook: true, seen: { bots: row.bots } })).relays, [], held)
    assert.deepEqual([kept(s), s.record()], [[], null], held)
    s.world.bots = []
    assert.deepEqual(shared(await s.worker.request('relay.create', { botId: NOVA.id, mode: 'orca' }))?.bots, [NOVA.id], held)
    await stop?.()
  }
})

test('settings an earlier shared relay left are not used for a new one', async () => {
  const s = await scene()
  s.sys.files.set(CONFIG, `version = 2\nstate_dir = "${DATA}"\n[api]\nlisten = "127.0.0.1:7799"\n[[bot]]\nid = "${JUNO.id}"\nname = "Juno"\n`)
  await assert.rejects(s.worker.request('relay.create', { botId: NOVA.id, mode: 'orca' }), /earlier shared relay with Juno/)
  assert.equal(s.world.running, null)
})

test('the record of the shared relay: every change stays, and a file in use is tried again', async () => {
  const s = await scene()
  const m = { instance: 'shared', configFile: CONFIG, port: 7790, mode: 'orca' as const }
  const { rename } = s.sys
  let busy = 3
  s.sys.rename = async (from, to) => {
    if (busy-- > 0) throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' })
    return rename(from, to)
  }
  await writeShared(s.sys, m)
  await Promise.all([
    changeShared(s.sys, (now) => ({ ...now, stopped: true })),
    changeShared(s.sys, (now) => ({ ...now, updateError: 'x' })),
    changeShared(s.sys, (now) => ({ ...now, cleanup: { [JUNO.id]: 'y' } }))
  ])
  assert.deepEqual(await readShared(s.sys), { ...m, stopped: true, updateError: 'x', cleanup: { [JUNO.id]: 'y' } })
  assert.deepEqual([...s.sys.files.keys()].filter((f) => f.endsWith('.new')), [])
})

test('a record that cannot be read is said, not taken for none', async () => {
  const s = await scene({ inRelay: [NOVA] })
  s.sys.files.set(RECORD, '{"port": 77')
  assert.match((await s.worker.request('relay.view')).problem ?? '', /cannot be read.*damaged/)
  await assert.rejects(s.worker.request('relay.create', { botId: JUNO.id, mode: 'orca' }), /cannot be read/)
  assert.equal(s.sys.files.get(RECORD), '{"port": 77')
})

test('the relay for several leaves alone the port of a relay that waits to move into it', async () => {
  const s = await scene()
  await storageOf({ whole: s.worker } as never).set('moves', { '/srv/relay.toml': { botId: JUNO.id, bot: 'Juno', state: 'waiting', port: 7781 } } as never)
  await s.worker.request('relay.create', { botId: NOVA.id, mode: 'orca' })
  assert.ok(Number(s.record()?.port) > 7781, String(s.record()?.port))
})

test('a new program for new relays leaves those that are there with theirs', async () => {
  const s = await scene()
  s.sys.files.set(RECORD, JSON.stringify({ port: 7790, mode: 'orca', stopped: true }))
  s.world.versions = [['', '0.2.9'], ['/tmp/', '0.3.0']]
  const view = await s.worker.request('relay.view')
  assert.equal(view.setup.updateAvailable, true)
  s.sys.http.set('https://api.github.com/', async () => { throw new Error('offline') })
  await assert.rejects(s.worker.request('relay.install', {}))
  assert.deepEqual([s.record()?.binary, s.record()?.binaryVersion], [PROGRAM, '0.2.9'])
})

/** A published 0.3.1, and what its download unpacks to. */
function published(s: Awaited<ReturnType<typeof scene>>) {
  const name = 'orca-relay-0.3.1-x86_64-unknown-linux-gnu.tar.gz'
  s.sys.http.set('https://api.github.com/', async () => new Response(JSON.stringify({
    tag_name: 'v0.3.1', assets: [{ name, digest: `sha256:${'ab'.repeat(32)}`, browser_download_url: `https://github.com/jonasbpa/orca-messenger-relay/releases/download/v0.3.1/${name}` }]
  })))
  s.world.versions.push(['/programs/', '0.3.1'])
  s.world.databaseVersions = { '0.3.0': 1, '0.3.1': 2 }
  return () => s.worker.request('relay.upgrade', { relay: SHARED, version: '0.3.1', running: '0.3.0' })
}
const databases = (s: Awaited<ReturnType<typeof scene>>) =>
  Object.fromEntries([...s.sys.files].filter(([f]) => f.startsWith(DATA) && f.endsWith('.db')).map(([f, text]) => [f.slice(DATA.length + 1), text]))
const MARKER = `${DATA}/checking-update`

for (const mode of ['orca', 'service'] as const) {
  test(`an update keeps every bot and connection, run ${mode === 'orca' ? 'inside Orca' : 'at logon'}`, async () => {
    const s = await scene({ inRelay: [NOVA, JUNO], mode })
    await until(() => !!s.world.running)
    const update = published(s)
    assert.deepEqual(await s.worker.request('relay.checkUpgrade', { relay: SHARED }), { version: '0.3.1', running: '0.3.0' })
    let marked = false
    const { writeText } = s.sys
    s.sys.writeText = async (path, text) => {
      if (path === MARKER) marked = !s.world.running
      return writeText(path, text)
    }
    const view = await update()
    assert.equal(shared(view)?.relay?.version, '0.3.1')
    assert.deepEqual([shared(view)?.link.mode, shared(view)?.link.running], [mode, true])
    assert.ok(marked, 'messages wait from before its first start')
    assert.deepEqual([s.sys.files.has(MARKER), s.record()?.updating, s.record()?.binaryVersion, s.record()?.stopped], [false, undefined, '0.3.1', false])
    assert.deepEqual(Object.values(databases(s)), ['connections v2', 'messages v2', 'messages v2'], 'and no copy is left')
    if (mode === 'service') assert.deepEqual(s.world.services, ['stop shared', 'uninstall shared', 'install shared', 'start shared'])
  })
}

const FAILURES: [string, RegExp, (s: Awaited<ReturnType<typeof scene>>) => void][] = [
  ['does not answer', /did not answer/, (s) => s.world.silent.add('0.3.1')],
  ['does not bring a connection back', /connection telegram did not come back/, (s) => s.world.lost.set('0.3.1', 'telegram')]
]
for (const mode of ['orca', 'service'] as const) {
  for (const [what, says, breaks] of FAILURES) {
    test(`a new version that ${what} is taken back, run ${mode === 'orca' ? 'inside Orca' : 'at logon'}`, async () => {
      const s = await scene({ inRelay: [NOVA, JUNO], mode })
      await until(() => !!s.world.running)
      const update = published(s)
      breaks(s)
      const failed = await update().then(() => null, (err: Error) => err.message)
      assert.match(failed!, /previous version runs again/)
      assert.match(failed!, says)
      const view = await s.worker.request('relay.view')
      assert.deepEqual([shared(view)?.relay?.version, shared(view)?.bots, shared(view)?.link.mode], ['0.3.0', [NOVA.id, JUNO.id], mode])
      assert.deepEqual(Object.values(databases(s)), ['connections v1', 'messages v1', 'messages v1'], 'the databases as they were')
      assert.deepEqual([s.sys.files.has(MARKER), s.record()?.updating, s.record()?.binary], [false, undefined, PROGRAM])
      // And its bots can still be changed.
      assert.ok(await s.worker.request('relay.removeBot', { botId: JUNO.id, keepWebhook: true }))
    })
  }
}

test('an update that takes longer than a request may is answered meanwhile, and its end is shown', async () => {
  const s = await scene({ inRelay: [NOVA] })
  await until(() => !!s.world.running)
  const update = published(s)
  s.world.silent.add('0.3.1')
  Object.assign(main.deps, { answerMs: 200, updateWaitMs: 120000 })
  const meanwhile = shared(await update())!
  assert.equal(meanwhile.link.updating, true)
  assert.deepEqual(meanwhile.bots, [NOVA.id])
  await assert.rejects(s.worker.request('relay.stop', { relay: SHARED }), /in progress/)
  await until(() => !!s.record()?.updateError)
  const after = shared(await s.worker.request('relay.view'))!
  assert.deepEqual([after.link.updating, after.relay?.version], [undefined, '0.3.0'])
  assert.match(after.link.updateError!, /previous version runs again/)
  // The next one that works clears it.
  Object.assign(main.deps, { answerMs, updateWaitMs: 2000 })
  s.world.silent.clear()
  await until(() => !!s.world.running)
  assert.equal(shared(await update())?.link.updateError, undefined)
})

test('a version that would switch a part off changes nothing', async () => {
  const s = await scene({ inRelay: [NOVA] })
  await until(() => !!s.world.running)
  const update = published(s)
  s.world.refuses.add('0.3.1')
  const { pid } = s.world.running!
  await assert.rejects(update(), /would switch off parts.*connection telegram: its token/)
  assert.deepEqual([s.world.running!.pid, s.record()?.updating], [pid, undefined])
})

test('an update Orca was closed in is taken back at the next start, or finished when it had gone through', async () => {
  for (const through of [false, true]) {
    const s = await scene({ inRelay: [NOVA], mode: 'service' })
    published(s)
    const next = `${DATA}/programs/next/orca-relay`
    s.sys.files.set(next, 'program')
    // As it is right after the new version's first start.
    s.end()
    for (const [i, file] of [`${DATA}/connections.db`, `${DATA}/bots/${NOVA.id}/relay.db`].entries()) {
      const what = i ? 'messages' : 'connections'
      s.sys.files.set(`${DATA}/before-update/${i}.db`, `${what} v1`)
      s.sys.files.set(file, `${what} v2`)
    }
    if (!through) s.sys.files.set(MARKER, '')
    s.sys.files.set(RECORD, JSON.stringify({
      port: 7790, mode: 'service', stopped: false, binary: PROGRAM, binaryVersion: '0.3.0',
      updating: { from: { binary: PROGRAM, binaryVersion: '0.3.0' }, to: { binary: next, binaryVersion: '0.3.1' }, backup: `${DATA}/before-update` }
    }))
    s.begin(next)
    await s.worker.deactivate()
    await s.open()
    await until(() => !s.record()?.updating && !s.sys.files.has(MARKER) && !Object.keys(databases(s)).some((f) => f.startsWith('before-update')))
    assert.equal(s.world.running?.program, through ? next : PROGRAM)
    assert.deepEqual(Object.values(databases(s)), through ? ['connections v2', 'messages v2'] : ['connections v1', 'messages v1'])
    assert.equal(s.record()?.binaryVersion, through ? '0.3.1' : '0.3.0')
    await stop?.()
  }
})
