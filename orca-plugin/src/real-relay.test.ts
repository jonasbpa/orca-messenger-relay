// The worker against a real orca-relay (opt-in: RELAY_PLUGIN_E2E_BIN=<path to orca-relay>): sets
// a relay up "inside Orca" in a temporary home, edits it through the API, and stops it with the
// worker. Nothing outside the temporary folder is touched (no service is installed).
import { mkdtemp, mkdir, copyFile, readdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { realSys, relayPaths } from './system'
import * as main from './worker'

const bin = process.env.RELAY_PLUGIN_E2E_BIN

test('sets up, edits and stops a real relay inside Orca', async () => {
  // Opt-in: runs only with RELAY_PLUGIN_E2E_BIN.
  if (!bin) return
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
    const edited = await worker.request('relay.saveSettings', { botId: 'e2e-bot', echo: false, quietMs: 3000 })
    assert.ok(edited.focus === 'bot' && 'relay' in edited && edited.relay?.settings.quietMs === 3000)
    assert.equal(edited.relay?.settings.echo, false)
    assert.ok((await readdir(env.ORCA_RELAY_DISCOVERY_DIR)).some((f) => f.startsWith('relay-')))
    // A connector of your own, through the session token, then removed again.
    const custom = await worker.request('relay.saveConnector', {
      botId: 'e2e-bot',
      id: 'signal',
      custom: { channel: 'signal', command: ['node', '-e', 'process.exit(1)'] },
      allowed: ['+15550100'],
      enabled: false
    })
    const added = custom.focus === 'bot' && 'relay' in custom ? custom.relay?.connectors.find((c) => c.id === 'signal') : undefined
    assert.equal(added?.preset, null)
    assert.equal(added?.channel, 'signal')
    assert.deepEqual(added?.allowed, ['+15550100'])
    const removed = await worker.request('relay.removeConnector', { botId: 'e2e-bot', id: 'signal' })
    assert.ok(removed.focus === 'bot' && 'relay' in removed && !removed.relay?.connectors.some((c) => c.id === 'signal'))
    // Removing the relay from the bot: it stops, its folders go, the bot is back to no relay.
    const gone = await worker.request('relay.removeRelay', { botId: 'e2e-bot', keepWebhook: true }, { timeoutMs: 60000 } as never)
    assert.ok(gone.focus === 'bot' && gone.link === null, JSON.stringify(gone))
    const instance = join(relayPaths(sys).configDir, 'bots')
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
