import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { link, mkdir, mkdtemp, open, readdir, readFile, realpath, rm, stat, statfs, writeFile, type FileHandle } from 'node:fs/promises'
import { freemem, tmpdir } from 'node:os'
import type { TranscriptionInfo } from './protocol'
import { pathsOf, relayPaths, type Sys } from './system'
import { MODEL_DISK_RESERVE, MODEL_REVISION, modelFilename, WHISPER_MODELS, type ModelFile, type WhisperHardware } from './transcription-models'

export type ModelDownload = { status: 'idle' } | { status: 'downloading'; received: number; total: number } |
  { status: 'ready'; path: string } | { status: 'error'; message: string }

export function modelsDirectory(sys: Sys): string {
  return pathsOf(sys).join(relayPaths(sys).dataDir, 'models')
}

function absolutePath(sys: Sys, path: string) {
  if (!pathsOf(sys).isAbsolute(path) || /[\u0000-\u001f]/.test(path)) {
    throw new Error('Enter an absolute path on the relay host.')
  }
  return path
}

async function diskBytes(sys: Sys, directory: string): Promise<number | null> {
  const { dirname } = pathsOf(sys)
  let path = directory
  while (path) {
    try {
      const result = await statfs(path)
      return result.bavail * result.bsize
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return null
      const parent = dirname(path)
      if (path === parent) return null
      path = parent
    }
  }
  return null
}

async function memoryBytes(sys: Sys): Promise<number> {
  const free = freemem()
  if (sys.platform !== 'linux') return free
  try {
    const cgroup = (await readFile('/proc/self/cgroup', 'utf8')).split('\n').find((row) => row.startsWith('0::/'))
    const dir = pathsOf(sys).join('/sys/fs/cgroup', cgroup?.slice(3) ?? '')
    const [limit, used] = await Promise.all([readFile(`${dir}/memory.max`, 'utf8'), readFile(`${dir}/memory.current`, 'utf8')])
    const available = Number(limit) - Number(used)
    return Number.isFinite(available) ? Math.max(0, Math.min(free, available)) : free
  } catch {
    return free
  }
}

/** Discover only known model filenames in the selected or existing installation directories. */
export async function inspectTranscription(sys: Sys, info: TranscriptionInfo, selected?: string): Promise<{
  hardware: WhisperHardware; files: ModelFile[]; directory: string
}> {
  const { dirname, join, basename } = pathsOf(sys)
  const directory = selected ? absolutePath(sys, selected.trim()) : modelsDirectory(sys)
  const dirs = new Set([directory, modelsDirectory(sys), join(sys.home, '.cache', 'whisper.cpp')])
  if (info.model) dirs.add(dirname(info.model))
  if (info.whisper) {
    dirs.add(join(dirname(info.whisper), 'models'))
    dirs.add(join(dirname(dirname(info.whisper)), 'models'))
  }
  const files = new Map<string, ModelFile>()
  for (const dir of dirs) {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    const paths = entries.filter((entry) => entry.isFile() && /^ggml-.*\.bin$/i.test(entry.name)).map((entry) => join(dir, entry.name))
    if (info.model && dirname(info.model) === dir) paths.push(info.model)
    for (const path of paths) {
      const real = await realpath(path).catch(() => null)
      if (!real || files.has(real)) continue
      const file = await open(real, 'r').catch(() => null)
      if (!file) continue
      try {
        const meta = await file.stat()
        const header = Buffer.alloc(4)
        if (!meta.isFile() || (await file.read(header, 0, 4, 0)).bytesRead !== 4 || header.readUInt32LE() !== 0x67676d6c) continue
        const name = basename(real)
        const match = WHISPER_MODELS.find((m) => name === modelFilename(m.id)) ??
          [...WHISPER_MODELS].sort((a, b) => b.id.length - a.id.length).find((m) =>
            [`ggml-${m.id}.`, `ggml-${m.id}-`].some((prefix) => name.startsWith(prefix)))
        const id = match?.id
        files.set(real, { path: real, name, bytes: meta.size, ...(id ? { id } : {}), englishOnly: name.includes('.en') })
      } finally {
        await file.close()
      }
    }
  }
  const [memory, availableDiskBytes] = await Promise.all([memoryBytes(sys), diskBytes(sys, directory)])
  const workerEstimate = Math.max(0, memory - 512 * 1024 ** 2)
  const usableMemoryBytes = Math.min(workerEstimate, info.usableMemoryBytes ?? workerEstimate)
  return { hardware: { cpuThreads: info.cpuThreads, usableMemoryBytes, availableDiskBytes }, files: [...files.values()], directory }
}

function probe(program: string, args: string[], sys: Sys): Promise<string | null> {
  const env = Object.fromEntries(Object.entries(sys.env).filter(([key]) => /^(PATH|SystemRoot|WINDIR|TEMP|TMP|HOME)$/i.test(key)))
  return new Promise((resolve) => {
    execFile(program, args, { env, timeout: 15000, maxBuffer: 128 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      resolve(err ? null : stdout + '\n' + stderr)
    })
  })
}

/** Whisper logs the selected device before attempting to initialize it. */
export function detectedAccelerator(output: string): string | null {
  const failed = new Set<string>()
  const selected: { device: string; backend: string }[] = []
  for (const line of output.split(/\r?\n/)) {
    const failure = /\bfailed to initialize ((?:CUDA|Metal|Vulkan|HIP|SYCL)\d*) backend\b/i.exec(line)
    if (failure) failed.add(failure[1].toLowerCase())
    const use = /\busing ((CUDA|Metal|Vulkan|HIP|SYCL)\d*) backend\b/i.exec(line)
    if (use) selected.push({ device: use[1].toLowerCase(), backend: use[2] })
  }
  return selected.find(({ device }) => !failed.has(device))?.backend ?? null
}

/** Run an opt-in check of the configured runtime with generated silence, never a message. */
export async function inspectAcceleration(sys: Sys, info: TranscriptionInfo): Promise<NonNullable<WhisperHardware['accelerator']> | null> {
  if (!info.whisper || !info.model || !info.modelFound) throw new Error('Set a Whisper runtime and model before checking acceleration.')
  const { join } = pathsOf(sys)
  const dir = await mkdtemp(join(tmpdir(), 'orca-whisper-check-'))
  const path = join(dir, 'silence.wav')
  try {
    const wav = Buffer.alloc(44 + 32000)
    wav.write('RIFF', 0); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8)
    wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22)
    wav.writeUInt32LE(16000, 24); wav.writeUInt32LE(32000, 28); wav.writeUInt16LE(2, 32)
    wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(32000, 40)
    await writeFile(path, wav)
    const output = await probe(info.whisper, ['-m', info.model, '-f', path, '-l', 'auto', '-dl'], sys)
    if (output === null) throw new Error('The Whisper runtime could not complete its acceleration check.')
    const backend = detectedAccelerator(output)
    if (!backend) return null
    const smi = sys.platform === 'win32' && sys.env.SystemRoot
      ? join(sys.env.SystemRoot, 'System32', 'nvidia-smi.exe')
      : '/usr/bin/nvidia-smi'
    const memory = backend.toLowerCase() === 'cuda'
      // Device indices can differ between CUDA and the driver tool. Use VRAM only when
      // the driver sees one device. Number rejects multiple output rows.
      ? Number((await probe(smi, ['--query-gpu=memory.free', '--format=csv,noheader,nounits'], sys))?.trim())
      : NaN
    return { backend, availableMemoryBytes: Number.isFinite(memory) && memory > 0 ? memory * 1024 ** 2 : null }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

export async function writeVerifiedModel(
  response: Response, file: Pick<FileHandle, 'writeFile'>, model: { bytes: number; sha256: string },
  signal: AbortSignal, progress: (received: number, total: number) => void
): Promise<void> {
  signal.throwIfAborted()
  if (!response.ok || !response.body) throw new Error('Could not download the model from its upstream source.')
  const size = Number(response.headers.get('content-length'))
  if (size && size !== model.bytes) {
    await response.body.cancel().catch(() => undefined)
    throw new Error('The download has an unexpected size.')
  }
  const hash = createHash('sha256')
  const reader = response.body.getReader()
  let received = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      signal.throwIfAborted()
      if (done) break
      received += value.byteLength
      if (received > model.bytes) throw new Error('The download exceeded the expected size.')
      hash.update(value)
      await file.writeFile(value)
      progress(received, model.bytes)
    }
  } finally {
    await reader.cancel().catch(() => undefined)
  }
  if (received !== model.bytes || hash.digest('hex') !== model.sha256) {
    throw new Error('Model checksum verification failed.')
  }
}

/** Stream, verify, and publish on the same filesystem. An existing file is never overwritten. */
export async function downloadWhisperModel(
  sys: Sys, id: string, folder: string, signal: AbortSignal, progress: (received: number, total: number) => void
): Promise<string> {
  const model = WHISPER_MODELS.find((m) => m.id === id)
  if (!model) throw new Error('Choose a model from the verified catalog.')
  const { join } = pathsOf(sys)
  const requested = absolutePath(sys, folder.trim())
  const free = await diskBytes(sys, requested)
  if (free === null || free < model.bytes + MODEL_DISK_RESERVE) throw new Error('Free up disk space or choose another folder.')
  await mkdir(requested, { recursive: true, mode: 0o700 })
  const dir = await realpath(requested)
  const name = modelFilename(model.id)
  const target = join(dir, name)
  if (await stat(target).catch(() => null)) throw new Error('A model with this filename already exists. Reuse it or choose another folder.')
  const staging = await mkdtemp(join(dir, '.orca-model-'))
  try {
    const part = join(staging, name)
    const file = await open(part, 'wx', 0o600)
    try {
      const response = await sys.fetch(`https://huggingface.co/ggerganov/whisper.cpp/resolve/${MODEL_REVISION}/${name}`, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(45 * 60_000)])
      })
      await writeVerifiedModel(response, file, model, signal, progress)
      await file.sync()
    } finally {
      await file.close()
    }
    signal.throwIfAborted()
    await link(part, target)
    return target
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}
