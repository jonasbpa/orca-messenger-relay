// The worker against a real orca-relay: sets a relay up "inside Orca" in a temporary home, edits
// it through the API, and stops it with the worker. Nothing outside the temporary folder is
// touched: no service is installed, Orca's CLI is a stand-in, and the ports are not the ones the
// plugin gives real relays. Opt-in: without RELAY_PLUGIN_E2E_BIN=<path to orca-relay> the test is
// reported as skipped, not as passed (CI's plugin job sets it).
import { spawn } from 'node:child_process'
import { mkdtemp, mkdir, copyFile, readdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { Connector } from './protocol'
import { realSys, relayPaths, type Sys } from './system'
import * as main from './worker'

const bin = process.env.RELAY_PLUGIN_E2E_BIN

/** Real relays get 7781 to 7880, so the test takes only the end of that range. */
const FIRST_PORT = 7860

/** Orca's CLI as this test sees it: a bot with no tools of its own. Records what it was asked. */
function standInCli(sys: Sys, program: string): string[][] {
  const calls: string[][] = []
  const { run, exists } = sys
  sys.env = { ...sys.env, ORCA_CLI_COMMAND: program }
  sys.execPath = join(program, '..', 'no-orca-here')
  sys.exists = async (path) => path === program || exists(path)
  sys.run = async (name, args, timeoutMs, env) => {
    // A removal looks for a logon service: never in this computer's own Task Scheduler or systemd.
    if (args.includes('service')) return { code: 0, stdout: 'the service is not registered', stderr: '' }
    if (name !== program) return run(name, args, timeoutMs, env)
    calls.push(args)
    if (args[1] === 'show') return { code: 1, stdout: '{"ok":false,"error":{"message":"webhook_not_found"}}', stderr: '' }
    return { code: 0, stdout: JSON.stringify({ ok: true, result: { own: [], hooks: [] } }), stderr: '' }
  }
  return calls
}

/** `test` is Node's own, which takes options; Orca's typings only declare the short form. */
const optIn = test as unknown as (name: string, options: { skip: string | false }, fn: () => unknown) => Promise<void>

optIn('sets up, edits and stops a real relay inside Orca', { skip: bin ? false : 'RELAY_PLUGIN_E2E_BIN is not set' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'relay-plugin-e2e-'))
  const sys = realSys()
  const env = {
    ...process.env,
    APPDATA: join(root, 'roaming'),
    LOCALAPPDATA: join(root, 'local'),
    XDG_CONFIG_HOME: join(root, 'config'),
    XDG_DATA_HOME: join(root, 'data'),
    ORCA_RELAY_DISCOVERY_DIR: join(root, 'instances')
  }
  sys.env = env
  sys.home = root
  const cli = standInCli(sys, join(root, 'orca-cli'))
  const portFree = sys.portFree
  sys.portFree = async (port) => port >= FIRST_PORT && portFree(port)
  // The relay the worker starts reads the same discovery folder.
  process.env.ORCA_RELAY_DISCOVERY_DIR = env.ORCA_RELAY_DISCOVERY_DIR
  const exe = process.platform === 'win32' ? 'orca-relay.exe' : 'orca-relay'
  // The plugin's own program folder, which it prefers to any orca-relay on the PATH.
  const binDir = relayPaths(sys).binDir
  await mkdir(binDir, { recursive: true })
  await copyFile(bin as string, join(binDir, exe))
  const botHome = join(root, 'bots', 'nova')
  await mkdir(botHome, { recursive: true })
  await writeFile(join(botHome, 'bot.json'), JSON.stringify({ id: 'e2e-bot', name: 'Nova' }))
  main.deps.sys = sys
  main.deps.version = '0.3.0'
  main.deps.restartWait = undefined
  main.deps.localWaitMs = 30000
  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'folder:bot', branch: '', displayName: 'nova', terminals: [] },
      'workspace.list': {
        workspaces: [{ id: 'folder:bot', kind: 'folder', name: 'nova', path: botHome, branch: null, hostId: 'local' }],
        truncated: false
      },
      'statusBar.update': { ok: true }
    }
  })
  const worker = await mountWorker(main, { host })
  try {
    const v = await worker.request('relay.create', { botId: 'e2e-bot', mode: 'orca' }, { timeoutMs: 60000 } as never)
    assert.ok(v.focus === 'bot' && v.link?.kind === 'local' && v.link.mode === 'orca' && 'relay' in v, JSON.stringify(v))
    assert.equal(v.relay?.botName, 'Nova')
    assert.ok(Number(new URL(v.link.url).port) >= FIRST_PORT, v.link.url)
    assert.ok(cli.every((args) => args[0] === 'bot' && args[1] === 'tools'), JSON.stringify(cli))
    const edited = await worker.request('relay.saveSettings', { botId: 'e2e-bot', echo: false, quietMs: 3000 })
    assert.ok(edited.focus === 'bot' && 'relay' in edited && edited.relay?.settings.quietMs === 3000)
    assert.equal(edited.relay?.settings.echo, false)
    assert.ok((await readdir(env.ORCA_RELAY_DISCOVERY_DIR)).some((f) => f.startsWith('relay-')))
    // A connector of your own (the template): reviewed, checked, connected, set up, removed. The
    // relay stays up all along.
    const template = join(import.meta.dirname, '..', '..', 'connectors', 'template')
    const bot = { botId: 'e2e-bot' }
    const found = await worker.request('relay.reviewConnector', { ...bot, path: template })
    assert.ok('review' in found, JSON.stringify(found))
    assert.deepEqual(found.review.watched, { files: ['orca-connector.json', 'package.json', 'src/main.js'], entry: true })
    let job = await worker.request('relay.startConnectorJob', { ...bot, kind: 'check', review: found.review.digest })
    while (job.state === 'running') {
      await new Promise((r) => setTimeout(r, 200))
      job = await worker.request('relay.connectorJob', { ...bot, id: job.id })
    }
    assert.equal(job.state, 'done', JSON.stringify(job))
    const id = found.suggest.id
    const planes = (view: unknown) => (view as { relay?: { connectors: Connector[] } }).relay?.connectors.find((c) => c.id === id)
    const added = planes(await worker.request('relay.saveConnector', { ...bot, id, review: found.review.digest, channel: found.suggest.channel, enabled: true }))
    assert.equal(added?.name, 'Paper Planes')
    assert.deepEqual(added?.custom?.settings.map((x) => x.key), ['passphrase', 'folder', 'paper'])
    await worker.request('relay.saveConnector', { ...bot, id, settings: { passphrase: 'invented' }, addAllowed: ['amelia'] })
    let now = planes(await worker.request('relay.view'))
    for (let i = 0; i < 40 && now?.state !== 'connected'; i++) {
      await new Promise((r) => setTimeout(r, 250))
      now = planes(await worker.request('relay.view'))
    }
    assert.equal(now?.state, 'connected', JSON.stringify(now))
    assert.deepEqual(now?.allowed, ['amelia'])
    assert.ok(!JSON.stringify(now).includes('invented'))
    assert.equal(planes(await worker.request('relay.removeConnector', { ...bot, id })), undefined)
    // Removing the relay from the bot, stopped and with a webhook Orca no longer has (invented;
    // nothing is sent to it): the relay's own settings file names it. A program still working in
    // the settings folder holds it for a moment, as a connector that is just ending does.
    await worker.request('relay.saveSettings', { ...bot, webhookUrl: 'https://connector.orca.dev/hooks/wh_A1b2C3d4E5f6G7h8/invented' })
    await worker.request('relay.stop', bot)
    const instance = join(relayPaths(sys).configDir, 'bots')
    const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 2500)'], { cwd: join(instance, (await readdir(instance))[0]), stdio: 'ignore' })
    await new Promise((r) => holder.once('spawn', r))
    const gone = await worker.request('relay.removeRelay', bot, { timeoutMs: 60000 } as never)
    assert.ok(gone.focus === 'bot' && gone.link === null && gone.notice === undefined, JSON.stringify(gone))
    assert.ok(cli.some((args) => args[0] === 'webhooks') && !cli.some((args) => args[0] === 'automations'), JSON.stringify(cli))
    assert.deepEqual(await readdir(instance), [])
  } finally {
    await worker.deactivate()
  }
  // The relay stopped with the worker and removed its discovery file.
  for (let i = 0; i < 40 && (await readdir(env.ORCA_RELAY_DISCOVERY_DIR)).some((f) => f.startsWith('relay-')); i++) {
    await new Promise((r) => setTimeout(r, 250))
  }
  assert.deepEqual((await readdir(env.ORCA_RELAY_DISCOVERY_DIR)).filter((f) => f.startsWith('relay-')), [])
  await rm(root, { recursive: true, force: true }).catch(() => undefined)
})
