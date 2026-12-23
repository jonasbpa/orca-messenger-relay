// Deleting folders with a program that really runs, on Windows, which does not delete one: a small
// program of the system, copied to a temporary folder under the relay's name, waits for its input.
// On other systems a running program can be deleted, so there is nothing to test.
import { spawn } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { assert, test } from 'orca/testing'
import { removePrograms } from './local'
import { clearMovedPrograms, removeFolder } from './removal'
import { realSys, relayPaths } from './system'

const onWindows = test as unknown as (name: string, options: { skip: string | false }, fn: () => unknown) => Promise<void>
const skip = process.platform === 'win32' ? false as const : 'only Windows holds a running program'

async function scene() {
  const root = await mkdtemp(join(tmpdir(), 'relay-plugin-held-'))
  const sys = realSys()
  sys.env = { ...process.env, APPDATA: join(root, 'roaming'), LOCALAPPDATA: join(root, 'local') }
  sys.home = root
  // Nothing is started here, above all not what edits the user's PATH.
  const runs: string[] = []
  sys.run = async (program) => {
    runs.push(program)
    return { code: 0, stdout: '', stderr: '' }
  }
  const ends: (() => Promise<void>)[] = []
  /** A copy that runs until its input is closed. */
  const hold = async (file: string) => {
    await mkdir(dirname(file), { recursive: true })
    await copyFile(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'sort.exe'), file)
    const child = spawn(file, [], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true, cwd: root })
    await new Promise((resolve, reject) => child.once('spawn', () => resolve(null)).once('error', reject))
    const ended = new Promise<void>((resolve) => child.once('exit', () => resolve()))
    const end = async () => {
      child.stdin.end()
      await ended
    }
    ends.push(end)
    return { end, running: () => child.exitCode === null }
  }
  const done = async () => {
    for (const end of ends) await end()
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
  const { dataDir, binDir } = relayPaths(sys)
  return { sys, runs, hold, done, dataDir, binDir, data: join(dataDir, 'bots', 'nova-1') }
}

/** Windows can hold a program for a moment after it ended. */
async function cleared(sys: ReturnType<typeof realSys>, aside: string): Promise<boolean> {
  for (let i = 0; i < 40; i++) {
    await clearMovedPrograms(sys)
    if (!(await sys.exists(aside))) return true
    await sys.sleep(100)
  }
  return false
}

onWindows('a relay’s folder goes while its tool still runs, and the program once that ended', { skip }, async () => {
  const s = await scene()
  try {
    const old = await s.hold(join(s.data, 'programs', '0.3.0-a', 'orca-relay.exe'))
    const tool = await s.hold(join(s.data, 'programs', '0.4.0-b', 'orca-relay.exe'))
    const other = join(s.dataDir, 'bots', 'other-2', 'programs', '0.4.0-c', 'orca-relay.exe')
    const theirs = await s.hold(other)
    await writeFile(join(s.data, 'relay.db'), 'db')
    await removeFolder(s.sys, s.data)
    assert.deepEqual(await readdir(join(s.dataDir, 'bots')), ['other-2'])
    assert.ok(old.running() && tool.running() && theirs.running(), 'no process is ended')
    assert.ok(await s.sys.exists(other), 'another relay’s program stays where it is')
    const aside = join(s.dataDir, 'removed-programs')
    assert.equal((await readdir(aside)).length, 2)
    // Still running at the next start: it stays, without an error, and so does what is not ours.
    await old.end()
    await writeFile(join(aside, 'notes.txt'), 'x')
    for (let i = 0; i < 40 && (await readdir(aside)).length > 2; i++) {
      await clearMovedPrograms(s.sys)
      await s.sys.sleep(100)
    }
    assert.equal((await readdir(aside)).length, 2)
    await rm(join(aside, 'notes.txt'))
    // The same relay folder can be used again meanwhile.
    await mkdir(s.data, { recursive: true })
    await tool.end()
    assert.ok(await cleared(s.sys, aside))
    assert.ok(await s.sys.exists(other) && await s.sys.exists(s.data))
  } finally {
    await s.done()
  }
})

onWindows('the installed programs go while a bot’s tool runs one, and the PATH after them', { skip }, async () => {
  const s = await scene()
  try {
    const tool = await s.hold(join(s.binDir, 'releases', '0.4.0', 'orca-relay.exe'))
    const byHand = await s.hold(join(s.binDir, 'orca-relay.exe'))
    await writeFile(join(s.binDir, 'releases', '0.4.0', 'whatsmeow-connector.exe'), 'x')
    await removePrograms(s.sys)
    assert.ok(!(await s.sys.exists(s.binDir)) && tool.running() && byHand.running())
    assert.deepEqual(s.runs, ['powershell'])
    await tool.end()
    await byHand.end()
    assert.ok(await cleared(s.sys, join(dirname(s.binDir), 'removed-programs')))
  } finally {
    await s.done()
  }
})

onWindows('a connector or another program still running there is named, not moved', { skip }, async () => {
  const s = await scene()
  try {
    const connector = await s.hold(join(s.data, 'programs', '0.4.0-b', 'whatsmeow-connector.exe'))
    await assert.rejects(removeFolder(s.sys, s.data), /whatsmeow-connector\.exe is in use/)
    assert.ok(connector.running())
    await connector.end()
    await removeFolder(s.sys, s.data)
    // Outside the relays' own folders nothing is moved.
    const elsewhere = join(s.sys.home, 'elsewhere')
    const program = await s.hold(join(elsewhere, 'orca-relay.exe'))
    await assert.rejects(removeFolder(s.sys, elsewhere), /orca-relay\.exe is in use/)
    await program.end()
  } finally {
    await s.done()
  }
})
