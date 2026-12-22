// Path checks against real files: what the panel says before a path goes to the relay.
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, assert, test } from 'orca/testing'
import { toolStatus } from './panel/logic'
import type { TranscriptionInfo } from './protocol'
import { realSys } from './system'
import { checkTranscriptionPath, unquotePath } from './transcription'

const sys = realSys()
let dir = ''
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true })
  dir = ''
})
const exe = (name: string) => process.platform === 'win32' ? `${name}.exe` : name

test('a missing, relative, quoted or non-program path says exactly what is wrong', async () => {
  dir = await mkdtemp(join(tmpdir(), 'orca-path-check-'))
  const missing = join(dir, 'nope', exe('whisper-cli'))
  assert.deepEqual(await checkTranscriptionPath(sys, 'whisper', missing), { ok: false, message: `Configured path ${missing}: not found.` })
  assert.deepEqual(await checkTranscriptionPath(sys, 'whisper', `"${missing}"`), { ok: false, message: `Configured path ${missing}: not found.` })
  assert.match((await checkTranscriptionPath(sys, 'whisper', 'whisper-cli') as { message: string }).message, /absolute path of whisper-cli/)
  assert.equal(unquotePath('  "C:\\x\\whisper-cli.exe" '), 'C:\\x\\whisper-cli.exe')

  const text = join(dir, exe('whisper-cli'))
  await writeFile(text, 'not a program')
  const notRunnable = await checkTranscriptionPath(sys, 'whisper', text)
  assert.equal(notRunnable.ok, false)
  assert.match((notRunnable as { message: string }).message, new RegExp(`^Configured path .*: not executable \\(`))

  await mkdir(join(dir, 'empty'))
  assert.match((await checkTranscriptionPath(sys, 'whisper', join(dir, 'empty')) as { message: string }).message, /is a folder without whisper-cli/)
})

test('a program that runs is accepted, and must look like the tool', async () => {
  // Node prints "Usage: node [options]" for --help, like whisper-cli does.
  const node = await checkTranscriptionPath(sys, 'whisper', process.execPath)
  assert.ok(node.ok && node.path === process.execPath && node.detail.startsWith(exe('whisper-cli')))
  const notFfmpeg = await checkTranscriptionPath(sys, 'ffmpeg', process.execPath)
  assert.match((notFfmpeg as { message: string }).message, /runs, but it does not look like ffmpeg/)
})

test('models need the GGML header; a folder is searched only for programs', async () => {
  dir = await mkdtemp(join(tmpdir(), 'orca-path-check-'))
  const model = join(dir, 'ggml-base.bin')
  await writeFile(model, Buffer.from([0x6c, 0x6d, 0x67, 0x67, 0, 0]))
  const ok = await checkTranscriptionPath(sys, 'model', model)
  assert.ok(ok.ok && ok.detail.startsWith('Base model'))
  const bad = join(dir, 'ggml-tiny.bin')
  await writeFile(bad, 'text')
  assert.deepEqual(await checkTranscriptionPath(sys, 'model', bad), { ok: false, message: `${bad} is not a GGML Whisper model.` })
  assert.match((await checkTranscriptionPath(sys, 'model', dir) as { message: string }).message, /is a folder: choose the model file/)
})

test('the card tells a configured path the relay cannot use from a missing program', () => {
  const t: TranscriptionInfo = { enabled: null, ready: false, ffmpegFound: true, whisperFound: false, modelFound: false, language: 'auto', cpuThreads: 4,
    ffmpeg: '/usr/bin/ffmpeg', ffmpegConfigured: 'ffmpeg', whisperConfigured: '/opt/whisper/whisper-cli' }
  assert.deepEqual(toolStatus(t, 'whisper'), { found: false, text: 'Whisper.cpp: configured path /opt/whisper/whisper-cli: not found.' })
  assert.deepEqual(toolStatus({ ...t, whisperConfigured: null }, 'whisper'), { found: false, text: 'Whisper.cpp is not installed on this computer.' })
  assert.deepEqual(toolStatus(t, 'ffmpeg'), { found: true, text: 'FFmpeg found at /usr/bin/ffmpeg.' })
  assert.deepEqual(toolStatus({ ...t, ffmpegFound: false, ffmpeg: null }, 'ffmpeg'), { found: false, text: 'FFmpeg is not installed on this computer.' })
})

test('the file dialog is the system\'s own, with fixed text only', async () => {
  const { pickCommand } = await import('./system')
  const win = pickCommand('win32', 'whisper', { SystemRoot: 'C:\\Windows' }, () => false)!
  assert.equal(win.program, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
  assert.deepEqual(win.args.slice(0, 4), ['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand'])
  const script = Buffer.from(win.args[4], 'base64').toString('utf16le')
  assert.match(script, /OpenFileDialog/)
  assert.match(script, /whisper-cli\.exe\|whisper-cli\.exe/)
  assert.deepEqual(pickCommand('darwin', 'model', {}, () => false), {
    program: '/usr/bin/osascript', args: ['-e', 'POSIX path of (choose file with prompt "Choose a Whisper model (ggml-*.bin)")']
  })
  assert.equal(pickCommand('linux', 'ffmpeg', {}, (n) => n === 'zenity')?.program, 'zenity')
  assert.equal(pickCommand('linux', 'ffmpeg', { HOME: '/home/u' }, (n) => n === 'kdialog')?.args[1], '/home/u')
  assert.equal(pickCommand('linux', 'ffmpeg', {}, () => false), undefined)
  const folder = Buffer.from(pickCommand('win32', 'folder', { SystemRoot: 'C:\\Windows' }, () => false)!.args[4], 'base64').toString('utf16le')
  // The modern Explorer dialog in folder mode, never the old folder tree.
  assert.match(folder, /IFileOpenDialog/)
  assert.match(folder, /options \| 0x20 \| 0x40/)
  assert.equal(folder.includes('FolderBrowserDialog'), false)
  assert.deepEqual(pickCommand('linux', 'folder', {}, (n) => n === 'zenity')?.args.slice(0, 2), ['--file-selection', '--directory'])
  assert.match(pickCommand('darwin', 'folder', {}, () => false)!.args[1], /choose folder/)
})
