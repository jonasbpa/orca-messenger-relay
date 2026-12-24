// The relay of a bot that was deleted in Orca: when it goes by itself, when it must not, and
// removing it by hand. Orca, the machine and the clock are stand-ins.
import { afterEach, assert, hostError, mockHost, test } from 'orca/testing'
import { ADMIN, fakeRelay, relayInfo, telegram } from './fake-relay'
import { discover, fakeSys } from './fake-sys'
import { instanceName } from './own-relay'
import { forSelected } from './selected-view'
import { mountStrict } from './strict-host'
import { descendants } from './system'
import * as main from './worker'

const GONE = { id: 'bot-1', name: 'Nova' }
const KEPT = { id: 'bot-2', name: 'Lyra' }
/** A bot as `orca bot list` gives it for a paired Orca server: in the same list, with its server. */
const paired = (bot: { id: string; name: string }) =>
  ({ ...bot, agent: 'claude', paused: false, linked: [], specialty: null, server: { name: 'new-computer', on: 'new-computer' } })
const BOTS = '/home/u/.orca/bots'
const INSTANCE = instanceName(GONE)
const CONFIG_DIR = `/home/u/.config/orca-relay/bots/${INSTANCE}`
const CONFIG = `${CONFIG_DIR}/relay.toml`
const DATA = `/home/u/.local/share/orca-relay/bots/${INSTANCE}`
const PROGRAM = '/home/u/.local/share/orca-relay/bin/orca-relay'
const CLI = '/opt/orca/bin/orca'
const MINUTE = 60000

type Row = { id: string; kind: 'folder' | 'worktree'; name: string; path: string; branch: string | null; hostId: string | null }
const home = (bot: { id: string; name: string }): Row =>
  ({ id: `folder:${bot.id}`, kind: 'folder', name: bot.name.toLowerCase(), path: `${BOTS}/${bot.name.toLowerCase()}`, branch: null, hostId: 'local' })

let stop: (() => Promise<void>) | undefined
const now = main.deps.now
afterEach(async () => {
  await stop?.()
  stop = undefined
  main.deps.now = now
})

type Options = { mode?: 'orca' | 'service'; running?: boolean; record?: Record<string, unknown>; others?: Record<string, Record<string, unknown>>; folderKept?: boolean; buffered?: number }

/** The bot is already missing, with its folder gone; the relay is stopped, as run inside Orca. */
async function scene({ mode = 'orca', running = false, record, others, folderKept = false, buffered = 0 }: Options = {}) {
  const relay = fakeRelay(relayInfo([telegram()]))
  relay.info.pending = { buffered }
  const sys = fakeSys(relay.fetch)
  sys.files.set(`${BOTS}/lyra/bot.json`, JSON.stringify(KEPT))
  if (folderKept) sys.files.set(`${BOTS}/nova/bot.json`, JSON.stringify(GONE))
  sys.files.set(PROGRAM, 'program')
  sys.files.set(CLI, 'cli')
  sys.env.ORCA_CLI_COMMAND = CLI
  const settings = JSON.stringify({ orcaBotId: GONE.id, stateDir: DATA, api: { listen: '127.0.0.1:7790' }, webhook: { url: '(set)' } })
  sys.files.set(CONFIG, settings)
  sys.files.set(`${DATA}/relay.db`, 'db')
  sys.files.set('/home/u/.local/share/orca-relay/bots/lyra/relay.db', 'another relay')
  if (running) discover(sys, 7790, ADMIN, GONE.id, CONFIG)
  const orca = {
    /** What `orca bot list` answers; a string is what it prints. */
    list: { bots: [KEPT], unreachable: [], clients: [] } as unknown,
    rows: [home(KEPT)] as Row[],
    rowsFail: false,
    truncated: false,
    focused: null as string | null
  }
  const calls: string[][] = []
  const urls: string[] = []
  const steps: string[] = []
  const run = sys.run
  sys.run = async (program, args, timeout, env) => {
    if (program !== CLI) {
      if (args.includes('service')) {
        steps.push(args.at(-1)!)
        if (args.at(-1) === 'stop') sys.files.delete('/disc/relay-7790.json')
      }
      return run(program, args, timeout, env)
    }
    assert.equal(args[args.indexOf('--environment') + 1], 'local', 'only the Orca of this computer is asked')
    calls.push(args.filter((a) => !['--environment', 'local', '--json'].includes(a)))
    if (args[0] === 'bot' && args[1] === 'list') {
      if (typeof orca.list === 'string') return { code: 1, stdout: orca.list, stderr: '' }
      return { code: 0, stdout: JSON.stringify({ ok: true, result: orca.list }), stderr: '' }
    }
    return { code: 1, stdout: '{"ok":false,"error":{"code":"invalid_argument","message":"No bot named bot-1"}}', stderr: '' }
  }
  const fetch = sys.fetch
  sys.fetch = async (url, init) => {
    urls.push(`${init?.method ?? 'GET'} ${url}`)
    return fetch(url, init)
  }
  const remove = sys.remove
  const locked = { path: '' }
  sys.remove = async (path) => {
    if (path === locked.path) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY', path: `${path}/relay.db` })
    if (path === DATA) steps.push('data')
    await remove(path)
  }
  sys.http.set('http://127.0.0.1:7790/v1/shutdown', async () => {
    sys.files.delete('/disc/relay-7790.json')
    return new Response('{"ok":true}')
  })
  let clock = 1_000_000
  Object.assign(main.deps, {
    sys, version: '0.3.0', localWaitMs: 1000, restartWait: { firstDelayMs: 0, stepMs: 1, totalMs: 200 }, statusEveryMs: 0, botsEveryMs: 0, now: () => clock
  })
  const managed = { [GONE.id]: { instance: INSTANCE, configFile: CONFIG, port: 7790, mode, stopped: !running, botName: GONE.name, ...record }, ...others }
  const status: { text: string; tooltip: string }[] = []
  const host = mockHost({
    storage: { managed },
    results: {
      'workspace.readContext': () => (orca.focused ? { workspaceId: orca.focused, branch: '', displayName: 'x', terminals: [] } : null),
      'workspace.list': () => orca.rowsFail ? Promise.reject(hostError('unavailable')) : { workspaces: orca.rows, truncated: orca.truncated },
      'statusBar.update': (item: { text: string; tooltip: string }) => {
        status.push(item)
        return { ok: true }
      }
    }
  } as Parameters<typeof mockHost>[0])
  const worker = forSelected(await mountStrict(main, { host }))
  stop = () => worker.deactivate()
  /** One look for the bots, that many minutes after the last. */
  const check = async (minutes = 5) => {
    clock += minutes * MINUTE
    await main.checkBots()
  }
  const records = () => host.data().storage.managed as Record<string, Record<string, unknown>>
  const settled = async () => {
    await new Promise((resolve) => setTimeout(resolve, 350))
    return status.at(-1)!
  }
  return { relay, sys, orca, calls, urls, steps, locked, worker, check, records, settled }
}
type Scene = Awaited<ReturnType<typeof scene>>

const untouched = (s: Scene) => {
  assert.ok(s.records()[GONE.id], 'the record stays')
  assert.ok(s.sys.files.has(CONFIG) && s.sys.files.has(`${DATA}/relay.db`), 'its files stay')
}
const cleared = (s: Scene) => {
  assert.equal(s.records()[GONE.id], undefined)
  assert.deepEqual([...s.sys.files.keys()].filter((f) => f.startsWith(DATA) || f.startsWith(CONFIG_DIR)), [])
  assert.ok(s.sys.files.has('/home/u/.local/share/orca-relay/bots/lyra/relay.db'), 'another relay stays')
}

test('the stopped relay of a deleted bot goes by itself at the second look, and the status bar with it', async () => {
  const s = await scene()
  await s.check()
  untouched(s)
  await s.check(1)
  untouched(s)
  await s.check()
  cleared(s)
  assert.ok(s.worker.logs.some((l) => /removed the relay of bot bot-1/.test(l)), 'a note in the log')
  assert.equal((await s.settled()).text, 'No relay running')
})

test('a removal by hand that already took everything but the record is finished, a left logon service too', async () => {
  const s = await scene({ record: { removal: { webhook: { deleted: true } } } })
  for (const file of [...s.sys.files.keys()]) if (file.startsWith(DATA) || file.startsWith(CONFIG_DIR)) s.sys.files.delete(file)
  await s.check()
  await s.check()
  cleared(s)
  assert.deepEqual(s.steps, ['uninstall', 'data'])
})

test('the cleanup is local: no webhook, automation, account or start is touched', async () => {
  for (const [mode, running] of [['orca', false], ['service', true]] as const) {
    const s = await scene({ mode, running })
    await s.check()
    await s.check()
    cleared(s)
    assert.deepEqual([...new Set(s.calls.map((c) => c.join(' ')))], ['bot list'], 'Orca is only asked for its bots')
    assert.deepEqual([...new Set(s.urls)].filter((u) => !/^(GET http:\/\/127\.0\.0\.1:7790\/(healthz|v1\/connectors|v1\/events)|POST http:\/\/127\.0\.0\.1:7790\/v1\/shutdown)/.test(u)), [])
    assert.equal(s.sys.children.length, 0)
    assert.ok(!s.sys.runs.some((r) => r.args.some((a) => ['run', 'start', 'install', 'logout', 'unlink'].includes(a))))
    await stop?.()
  }
})

test('no usable list never counts as deleted', async () => {
  const cases: Record<string, (s: Scene) => void> = {
    'an error': (s) => { s.orca.list = '{"ok":false,"error":{"message":"runtime_unavailable"}}' },
    'not an answer': (s) => { s.orca.list = 'Orca is starting' },
    'no list in it': (s) => { s.orca.list = {} },
    'a bot without an ID': (s) => { s.orca.list = { bots: [KEPT, { name: 'x' }], unreachable: [] } },
    'no command line': (s) => { s.sys.files.delete(CLI) },
    'no workspaces': (s) => { s.orca.rowsFail = true }
  }
  for (const [name, set] of Object.entries(cases)) {
    const s = await scene()
    set(s)
    for (let i = 0; i < 4; i++) await s.check()
    untouched(s)
    assert.equal((await s.worker.request('relay.view')).left, undefined, name)
    await stop?.()
  }
})

test('an incomplete or doubtful list removes nothing by itself: the relay is offered by hand', async () => {
  const cases: Record<string, (s: Scene) => void> = {
    // Also what Orca answers while its data is not loaded.
    'an empty list': (s) => { s.orca.list = { bots: [], unreachable: [] } },
    'no bot at all in Orca': (s) => { s.orca.list = { bots: [], unreachable: [] }; s.orca.rows = [] },
    'a server out of reach': (s) => { s.orca.list = { bots: [KEPT], unreachable: [{ name: 'server' }] } },
    'no word on servers': (s) => { s.orca.list = { bots: [KEPT] } },
    'workspaces cut short': (s) => { s.orca.truncated = true },
    'a bot folder the list lacks': (s) => {
      s.sys.files.set(`${BOTS}/vega/bot.json`, JSON.stringify({ id: 'bot-3', name: 'Vega' }))
      s.orca.rows.push(home({ id: 'bot-3', name: 'Vega' }))
    },
    'the list of another Orca': (s) => { s.orca.list = { bots: [{ id: 'bot-9', name: 'Mira' }], unreachable: [] } },
    'a bot.json that cannot be read': (s) => { s.sys.files.set(`${BOTS}/nova/bot.json`, '{') },
    'its folder kept': (s) => { s.sys.files.set(`${BOTS}/nova/bot.json`, JSON.stringify(GONE)) },
    // Another bot may have its name, or its folder a new one.
    'its folder under another name': (s) => { s.sys.files.set(`${BOTS}/old-nova/bot.json`, JSON.stringify(GONE)) }
  }
  for (const [name, set] of Object.entries(cases)) {
    const s = await scene()
    set(s)
    await s.check()
    assert.equal((await s.worker.request('relay.view')).left, undefined, `${name}: one look is not enough`)
    for (let i = 0; i < 3; i++) await s.check()
    untouched(s)
    assert.deepEqual((await s.worker.request('relay.view')).left, [{ botId: GONE.id, bot: 'Nova', why: 'unlisted', mode: 'orca' }], name)
    await stop?.()
  }
})

test('a bot listed only on a paired computer is not here: its relay is offered by hand, with no bot selected', async () => {
  const client = { name: 'new-computer', onClient: 'new-computer', bots: [GONE] }
  const lists: Record<string, unknown> = {
    'a paired server': { bots: [paired(GONE)], unreachable: [] },
    'a paired server with more bots': { bots: [paired(GONE), paired(KEPT)], unreachable: [], clients: [] },
    'a paired computer that connects to this one': { bots: [], unreachable: [], clients: [client] },
    both: { bots: [paired(GONE)], unreachable: [], clients: [client] }
  }
  for (const [name, list] of Object.entries(lists)) {
    for (const folderKept of [false, true]) {
      const s = await scene({ folderKept })
      s.orca.list = list
      // Orca also lists the workspaces of a paired server; the path is one of that computer.
      s.orca.rows = [{ ...home(GONE), hostId: 'runtime:new-computer' }]
      for (let i = 0; i < 4; i++) await s.check()
      untouched(s)
      assert.deepEqual(await s.worker.request('relay.view'),
        { focus: 'none', left: [{ botId: GONE.id, bot: 'Nova', why: 'unlisted', mode: 'orca' }] }, name)
      assert.deepEqual(await s.worker.request('relay.removeLeft', { botId: GONE.id }), { focus: 'none' })
      cleared(s)
      assert.deepEqual([...new Set(s.calls.map((c) => c.join(' ')))], ['bot list'], 'no webhook or tool step')
      assert.deepEqual(s.urls.filter((u) => !u.startsWith('GET http://127.0.0.1:7790/')), [])
      await stop?.()
    }
  }
})

test('a bot that moved to a paired computer loses its relay here by itself only under the usual rule', async () => {
  // Another bot is here, the lists are complete and the folder is gone.
  const s = await scene()
  s.orca.list = { bots: [KEPT, paired(GONE)], unreachable: [] }
  s.orca.rows.push({ ...home(GONE), hostId: 'runtime:new-computer' })
  await s.check()
  untouched(s)
  await s.check()
  cleared(s)
  await stop?.()
  // Its folder is still here, and this Orca had it earlier in this run.
  const seen = await scene({ folderKept: true })
  const now = seen.orca.list
  seen.orca.list = { bots: [KEPT, GONE, paired(GONE)], unreachable: [] }
  await seen.check()
  seen.orca.list = now
  await seen.check()
  await seen.check()
  cleared(seen)
})

test('a selected bot of a paired computer is not read from the folder kept here at the same path', async () => {
  // Both computers have the same user folder; Orca may also still have a workspace of this one.
  const there: Row = { ...home(GONE), hostId: 'runtime:new-computer' }
  const s = await scene({ folderKept: true })
  s.orca.list = { bots: [KEPT, paired(GONE)], unreachable: [] }
  s.orca.rows.push(there)
  s.orca.focused = there.id
  assert.deepEqual(await s.worker.request('relay.view'), { focus: 'none' })
  for (const [request, input] of [
    ['relay.start', {}], ['relay.create', { mode: 'orca' }], ['relay.setMode', { mode: 'service' }], ['relay.removeRelay', { keepWebhook: true }]
  ] as const) {
    await assert.rejects(s.worker.request(request as never, { botId: GONE.id, relay: GONE.id, ...input } as never), /Orca does not have this bot on this computer/)
  }
  untouched(s)
  assert.equal(s.sys.children.length, 0, 'no second copy with the same accounts')
  assert.ok(s.calls.every((call) => call.join(' ') === 'bot list'), 'no tool or webhook of the bot is touched')
  // The old relay is still reached without selecting its bot.
  await s.check()
  await s.check()
  assert.deepEqual(await s.worker.request('relay.view'),
    { focus: 'none', left: [{ botId: GONE.id, bot: 'Nova', why: 'unlisted', mode: 'orca' }] })
  assert.deepEqual(await s.worker.request('relay.removeLeft', { botId: GONE.id }), { focus: 'none' })
  cleared(s)
})

test('a selected bot of this computer is found as before, whatever else has its workspace ID', async () => {
  const there: Row = { ...home(GONE), hostId: 'runtime:new-computer' }
  for (const hostId of ['local', null, 'ssh:build-box']) {
    const here: Row = { ...home(GONE), hostId }
    for (const rows of [[here], [there, here], [here, there]]) {
      const s = await scene({ folderKept: true })
      s.orca.rows = rows
      s.orca.focused = here.id
      const view = await s.worker.request('relay.view')
      assert.ok(view.focus === 'bot' && view.bot.id === GONE.id && view.link?.kind === 'local', String(hostId))
      await stop?.()
    }
  }
  // A folder in WSL is one of this computer, by its network path.
  const s = await scene()
  const path = '\\\\wsl.localhost\\Ubuntu\\home\\u\\.orca\\bots\\nova'
  s.sys.platform = 'win32'
  s.sys.files.set(`${path.replaceAll('\\', '/')}/bot.json`, JSON.stringify(GONE))
  s.orca.rows = [{ ...home(GONE), path }]
  s.orca.focused = home(GONE).id
  const view = await s.worker.request('relay.view')
  assert.ok(view.focus === 'bot' && view.bot.id === GONE.id)
})

test('having seen a bot on a paired computer is not having seen it here', async () => {
  const s = await scene({ folderKept: true })
  const unpaired = s.orca.list
  s.orca.list = { bots: [KEPT, paired(GONE)], unreachable: [] }
  s.orca.rows.push({ ...home(GONE), hostId: 'runtime:new-computer' })
  await s.check()
  s.orca.list = unpaired
  s.orca.rows = [home(KEPT)]
  for (let i = 0; i < 3; i++) await s.check()
  untouched(s)
  assert.equal((await s.worker.request('relay.view')).left?.[0].why, 'unlisted')
})

test('on the computer where the bot lives its relay stays, whatever other computers list', async () => {
  const client = { name: 'old-computer', onClient: 'old-computer', bots: [GONE] }
  for (const bots of [[GONE], [GONE, paired(GONE)], [paired(GONE), GONE, KEPT], [KEPT, GONE, paired(KEPT)]]) {
    // A project-group folder of this computer has no host ID; a bot's folder need not be open.
    for (const rows of [[home(GONE)], [{ ...home(GONE), hostId: null }], []] as Row[][]) {
      const s = await scene({ folderKept: true })
      s.orca.list = { bots, unreachable: [], clients: [client] }
      s.orca.rows = [...rows, { ...home(GONE), hostId: 'runtime:old-computer' }]
      for (let i = 0; i < 4; i++) await s.check()
      untouched(s)
      assert.equal((await s.worker.request('relay.view')).left, undefined)
      await stop?.()
    }
  }
})

test('a bot is known by its ID, not its name', async () => {
  // Renamed: still there.
  const renamed = await scene()
  renamed.orca.list = { bots: [KEPT, { id: GONE.id, name: 'Other name' }], unreachable: [] }
  for (let i = 0; i < 3; i++) await renamed.check()
  untouched(renamed)
  assert.equal((await renamed.worker.request('relay.view')).left, undefined)
  await stop?.()
  // Another bot took the name of the deleted one.
  const reused = await scene()
  const again = { id: 'bot-7', name: GONE.name }
  reused.sys.files.set(`${BOTS}/nova/bot.json`, JSON.stringify(again))
  reused.orca.rows.push(home(again))
  reused.orca.list = { bots: [KEPT, again], unreachable: [] }
  await reused.check()
  await reused.check()
  cleared(reused)
})

test('a bot back in the list, or a look without an answer, starts the count again', async () => {
  for (const between of [{ bots: [KEPT, GONE], unreachable: [] }, '{"ok":false}'] as unknown[]) {
    const s = await scene()
    const absent = s.orca.list
    await s.check()
    s.orca.list = between
    await s.check()
    s.orca.list = absent
    // The bot was seen meanwhile, or not: either way a first look again.
    await s.check()
    untouched(s)
    await s.check()
    cleared(s)
    await stop?.()
  }
})

test('with its folder kept, only a bot this run saw in Orca counts as deleted', async () => {
  const s = await scene({ folderKept: true })
  s.orca.rows.push(home(GONE))
  const without = s.orca.list
  s.orca.list = { bots: [KEPT, GONE], unreachable: [] }
  await s.check()
  assert.deepEqual(s.calls, [['bot', 'list']], 'an open folder does not say that Orca has the bot')
  await s.check()
  assert.equal(s.calls.length, 1, 'once its list did, the open folder is enough')
  s.orca.rows = [home(KEPT)]
  s.orca.list = without
  await s.check()
  untouched(s)
  await s.check()
  cleared(s)
  assert.ok(s.sys.files.has(`${BOTS}/nova/bot.json`), 'the bot’s folder is not the plugin’s')
})

test('opening the folder of another profile’s bot, or a copy of it, is not having seen the bot', async () => {
  for (const path of [`${BOTS}/nova`, '/home/u/copies/nova']) {
    const s = await scene({ folderKept: true })
    s.sys.files.set(`${path}/bot.json`, JSON.stringify(GONE))
    s.orca.rows.push({ ...home(GONE), path })
    await s.check()
    await s.check()
    s.orca.rows = [home(KEPT)]
    for (let i = 0; i < 3; i++) await s.check()
    untouched(s)
    assert.equal((await s.worker.request('relay.view')).left?.[0].why, 'unlisted')
    await stop?.()
  }
})

test('a bot folder that cannot be looked into may be the bot’s; a stray file is not', async () => {
  const failing = (code: string) => (s: Scene) => {
    const { readText, list } = s.sys
    s.sys.list = async (dir) => (dir === BOTS ? [...(await list(dir)), 'away'] : list(dir))
    s.sys.readText = async (p) => {
      if (p.startsWith(`${BOTS}/away`)) throw Object.assign(new Error(code), { code })
      return readText(p)
    }
  }
  const cases: Record<string, (s: Scene) => void> = {
    'a link to a drive that is not there': failing('ENOENT'),
    'no access': failing('EACCES'),
    'a folder without a bot.json': (s) => { s.sys.files.set(`${BOTS}/away/notes.txt`, 'x') }
  }
  for (const [name, set] of Object.entries(cases)) {
    const s = await scene()
    set(s)
    for (let i = 0; i < 3; i++) await s.check()
    untouched(s)
    assert.equal((await s.worker.request('relay.view')).left?.[0].why, 'unlisted', name)
    await s.worker.request('relay.removeLeft', { botId: GONE.id })
    cleared(s)
    await stop?.()
  }
  // Windows says ENOENT, not ENOTDIR, for a path below a file.
  for (const code of ['ENOTDIR', 'ENOENT']) {
    const s = await scene()
    s.sys.files.set(`${BOTS}/.DS_Store`, 'x')
    const { readText } = s.sys
    s.sys.readText = async (p) => {
      if (p === `${BOTS}/.DS_Store/bot.json`) throw Object.assign(new Error(code), { code })
      return readText(p)
    }
    await s.check()
    await s.check()
    cleared(s)
    await stop?.()
  }
})

test('with several deleted bots, one that comes back while another’s relay goes keeps its own', async () => {
  const second = { id: 'bot-4', name: 'Vega' }
  const instance = instanceName(second)
  const config = `/home/u/.config/orca-relay/bots/${instance}/relay.toml`
  const data = `/home/u/.local/share/orca-relay/bots/${instance}`
  for (const answer of [{ bots: [KEPT, second], unreachable: [] }, '{"ok":false}'] as unknown[]) {
    const s = await scene({ others: { [second.id]: { instance, configFile: config, port: 7792, mode: 'orca', stopped: true, botName: 'Vega' } } })
    s.sys.files.set(config, JSON.stringify({ orcaBotId: second.id, stateDir: data, api: { listen: '127.0.0.1:7792' } }))
    s.sys.files.set(`${data}/relay.db`, 'db')
    const { remove } = s.sys
    s.sys.remove = async (path) => {
      if (path === DATA) s.orca.list = answer
      await remove(path)
    }
    await s.check()
    await s.check()
    cleared(s)
    assert.ok(s.records()[second.id])
    assert.ok(s.sys.files.has(config) && s.sys.files.has(`${data}/relay.db`))
    await stop?.()
  }
})

test('only the relays the plugin set up are looked at', async () => {
  const s = await scene()
  s.sys.files.set('/home/u/.config/orca-relay/relay.toml', 'orca_bot_id = "bot-8"')
  discover(s.sys, 7795, ADMIN, 'bot-8', '/home/u/.config/orca-relay/relay.toml')
  await s.check()
  await s.check()
  cleared(s)
  assert.ok(s.sys.files.has('/home/u/.config/orca-relay/relay.toml'))
  assert.ok(!s.urls.some((u) => u.includes('7795') && u.startsWith('POST')))
  await stop?.()
  // No relay of the plugin: Orca is not even asked.
  const none = await scene()
  await none.check()
  await none.check()
  none.calls.length = 0
  await none.check()
  assert.deepEqual(none.calls, [])
})

test('a relay run inside Orca is ended without its normal stop, and leaves nothing to find it by', async () => {
  const s = await scene({ buffered: 3, record: { stopped: false } })
  // The worker starts it when it is mounted.
  while (!s.sys.children.length) await s.sys.sleep(1)
  const child = s.sys.children[0]
  discover(s.sys, 7790, ADMIN, GONE.id, CONFIG, child.pid)
  s.sys.ownsListener = async () => !child.killed
  s.sys.http.set('http://127.0.0.1:7790', async () => {
    if (child.killed) throw new TypeError('fetch failed')
    return s.relay.fetch('http://127.0.0.1:7790/healthz')
  })
  await s.check()
  assert.ok(!child.killed)
  await s.check()
  assert.ok(child.killed && !child.inputClosed)
  assert.ok(!s.sys.files.has('/disc/relay-7790.json'))
  assert.equal(s.sys.children.length, 1, 'not started again')
  cleared(s)
})

test('a logon service with waiting messages is not stopped by itself; once none waits it goes, stopped first', async () => {
  const s = await scene({ mode: 'service', running: true, buffered: 2 })
  await s.check()
  await s.check()
  untouched(s)
  assert.deepEqual(s.steps, [])
  assert.deepEqual((await s.worker.request('relay.view')).left, [{ botId: GONE.id, bot: 'Nova', why: 'waiting', mode: 'service', sends: 2 }])
  s.relay.info.pending = { buffered: 0 }
  await s.check()
  cleared(s)
  assert.deepEqual(s.steps, ['stop', 'uninstall', 'data'])
})

test('a folder another relay uses stays', async () => {
  const s = await scene({ others: { [KEPT.id]: { instance: 'lyra', configFile: CONFIG, port: 7791, mode: 'orca', stopped: true, botName: 'Lyra' } } })
  await s.check()
  await s.check()
  untouched(s)
  assert.match((await s.worker.request('relay.view')).left?.[0].error ?? '', /Another bot uses this relay’s folder/)
})

test('a step that fails keeps the record and says what is left; by hand it goes, with no bot selected', async () => {
  const s = await scene()
  s.locked.path = DATA
  await s.check()
  await s.check()
  assert.ok(s.records()[GONE.id])
  const status = await s.settled()
  assert.equal(status.text, 'No relay running · 1 without a bot')
  const view = await s.worker.request('relay.view')
  assert.equal(view.focus, 'none')
  assert.equal(view.left?.[0].why, 'failed')
  assert.match(view.left?.[0].error ?? '', /Still there: data and settings/)
  // It is not tried again by itself.
  s.locked.path = ''
  await s.check()
  assert.ok(s.records()[GONE.id])
  const after = await s.worker.request('relay.removeLeft', { botId: GONE.id })
  assert.equal(after.left, undefined)
  cleared(s)
  assert.equal((await s.settled()).text, 'No relay running')
})

test('by hand nothing goes when Orca has the bot after all, gives no answer, or never lacked it', async () => {
  const s = await scene({ folderKept: true })
  await assert.rejects(s.worker.request('relay.removeLeft', { botId: GONE.id }), /on the Relay tab/)
  await s.check()
  await s.check()
  const absent = s.orca.list
  s.orca.list = '{"ok":false}'
  await s.check()
  assert.equal((await s.worker.request('relay.view')).left?.length, 1, 'still offered')
  await assert.rejects(s.worker.request('relay.removeLeft', { botId: GONE.id }), /did not list its bots/)
  // Its own workspace list still answers, and so does the bot list again.
  s.orca.list = { bots: [KEPT, GONE], unreachable: [] }
  await assert.rejects(s.worker.request('relay.removeLeft', { botId: GONE.id }), /lists the bot of this relay again/)
  untouched(s)
  assert.equal((await s.worker.request('relay.view')).left, undefined)
  // Seen in Orca now: missing again, it was deleted.
  s.orca.list = absent
  await s.check()
  await s.check()
  cleared(s)
})

test('by hand, with no bot selected or none at all, the relay goes on this computer only', async () => {
  for (const none of [false, true]) {
    const s = await scene({ folderKept: true, mode: 'service', running: true, buffered: 1 })
    if (none) Object.assign(s.orca, { list: { bots: [], unreachable: [] }, rows: [] })
    await s.check()
    await s.check()
    const view = await s.worker.request('relay.view')
    assert.deepEqual(view, { focus: 'none', left: [{ botId: GONE.id, bot: 'Nova', why: 'unlisted', mode: 'service', sends: 1 }] })
    assert.deepEqual(await s.worker.request('relay.removeLeft', { botId: GONE.id }), { focus: 'none' })
    cleared(s)
    assert.ok(s.worker.logs.some((l) => /removed the relay of bot bot-1/.test(l)), 'a note in the log')
    assert.deepEqual([...new Set(s.calls.map((c) => c.join(' ')))], ['bot list'])
    await stop?.()
  }
})

test('the relays without a bot also show with another bot selected', async () => {
  const s = await scene({ folderKept: true })
  s.orca.focused = `folder:${KEPT.id}`
  await s.check()
  await s.check()
  const view = await s.worker.request('relay.view')
  assert.ok(view.focus === 'bot' && view.bot.id === KEPT.id)
  assert.equal(view.left?.length, 1)
})

test('the programs a relay started are found through all levels, and no other', () => {
  assert.deepEqual(descendants(10, '  1 0\n 10 1\n 11 10\n 12 11\n 20 1\n 21 20\n'), [11, 12])
  assert.deepEqual(descendants(10, ''), [])
})
