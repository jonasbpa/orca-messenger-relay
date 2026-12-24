// For the tests: a relay of one bot, as panels before the relay for several bots set it up. New ones
// are not made any more, but those that are there keep working and are looked after as before.
import { createHash } from 'node:crypto'
import type { TestWorker } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { outboxOf, type Managed } from './local'
import type { Bot, RelayMode } from './protocol'
import type { SelectedView, SelectedWorker } from './selected-view'
import { pathsOf, relayPaths, type Sys } from './system'

export const instanceName = (bot: Pick<Bot, 'id'>) => `bot-${createHash('sha256').update(bot.id).digest('hex').slice(0, 32)}`

const apis = new WeakMap<TestWorker, OrcaWorkerApi>()

/** Keeps a mounted worker's own API, for `ownRelay`. */
export const keepApi = (worker: TestWorker, orca: OrcaWorkerApi | undefined) => {
  if (orca) apis.set(worker, orca)
}

/** The storage of a mounted worker. */
export const storageOf = (worker: SelectedWorker) => apis.get(worker.whole)!.storage

/** Writes the relay.toml, notes the relay in the plugin's storage and starts it. */
export async function ownRelay(worker: SelectedWorker, sys: Sys, bin: string, bot: Bot, home: string, mode: RelayMode, port = 7781): Promise<SelectedView> {
  const { join } = pathsOf(sys)
  const instance = instanceName(bot)
  const configFile = join(relayPaths(sys).configDir, 'bots', instance, 'relay.toml')
  await sys.makeDir(join(configFile, '..'))
  const args = ['init', '--path', configFile, '--state-dir', join(relayPaths(sys).dataDir, 'bots', instance), '--bot-name', bot.name,
    '--orca-bot-id', bot.id, '--listen', `127.0.0.1:${port}`, '--send-dir', outboxOf(sys, home)]
  const made = await sys.run(bin, args, 30000, sys.env)
  if (made.code !== 0) throw new Error(made.stderr)
  const storage = storageOf(worker)
  const m: Managed = { instance, configFile, port, mode, botName: bot.name, stopped: true, needsServiceInstall: mode === 'service' }
  await storage.set('managed', { ...await storage.get('managed') as object | undefined, [bot.id]: m } as never)
  return worker.request('relay.start', { relay: bot.id }, { timeoutMs: 60000 } as never)
}
