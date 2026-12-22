// The prompt the owner hands to an agent (usually the bot itself) to set transcription up on the
// relay's computer end to end, with the panel's recommendation. Pure (no Node), so the panel
// bundles it too.
import { modelFilename, modelUrl, WHISPER_MODELS, type ModelId } from './transcription-models'

export type AgentPromptInput = {
  botName: string
  botId: string
  platform: string
  /** The relay program of this bot, and whether it has `orca-relay transcription`. */
  program: string | null
  cli: boolean
  model: ModelId
  /** Why the panel recommends this model. */
  reason: string
  /** An installed model file to reuse instead of downloading. */
  modelPath?: string | null
  /** The folder the panel downloads models to. */
  modelsDir: string
  language: string
  ffmpeg?: string | null
  whisper?: string | null
}

const size = (bytes: number) => bytes < 1024 ** 3 ? `${Math.round(bytes / 1024 ** 2)} MiB` : `${(bytes / 1024 ** 3).toFixed(2)} GiB`

function join(platform: string, dir: string, name: string): string {
  const sep = platform === 'win32' ? '\\' : '/'
  return dir.endsWith(sep) ? `${dir}${name}` : `${dir}${sep}${name}`
}

/** PowerShell also ends a single-quoted string at a typographic quote (U+2018 to U+201B). */
function quote(platform: string, value: string): string {
  return platform === 'win32' ? `'${value.replace(/['\u2018-\u201b]/g, (quote) => quote.repeat(2))}'` : `'${value.replace(/'/g, `'\\''`)}'`
}

function installSteps(platform: string, ffmpeg: string | null | undefined, whisper: string | null | undefined, toolsDir: string): string[] {
  const steps: string[] = []
  if (ffmpeg) {
    steps.push(`FFmpeg is already installed at ${ffmpeg}. Keep it.`)
  } else if (platform === 'win32') {
    steps.push('Install FFmpeg: `winget install --id Gyan.FFmpeg -e --accept-source-agreements --accept-package-agreements`, then find the absolute path of ffmpeg.exe (`Get-Command ffmpeg` in a new shell, or under %LOCALAPPDATA%\\Microsoft\\WinGet\\Packages).')
  } else if (platform === 'darwin') {
    steps.push('Install FFmpeg: `brew install ffmpeg`, then note the absolute path of `ffmpeg` (`command -v ffmpeg`).')
  } else {
    steps.push('Install FFmpeg with the system package manager (for example `sudo apt install ffmpeg` or `sudo dnf install ffmpeg`), then note the absolute path of `ffmpeg` (`command -v ffmpeg`). Ask me before using sudo.')
  }
  if (whisper) {
    steps.push(`Whisper.cpp is already installed at ${whisper}. Keep it.`)
  } else if (platform === 'win32') {
    steps.push(`Install Whisper.cpp: from the latest release at https://github.com/ggml-org/whisper.cpp/releases download whisper-bin-x64.zip (or whisper-cublas-*-bin-x64.zip only if this computer has an NVIDIA GPU with a current driver), extract it into ${toolsDir}, and use the absolute path of whisper-cli.exe inside it.`)
  } else if (platform === 'darwin') {
    steps.push('Install Whisper.cpp: `brew install whisper-cpp`, then note the absolute path of `whisper-cli` (`command -v whisper-cli`).')
  } else {
    steps.push(`Install Whisper.cpp: build it from https://github.com/ggml-org/whisper.cpp (\`cmake -B build && cmake --build build -j --config Release\`) in ${toolsDir}, and use the absolute path of build/bin/whisper-cli.`)
  }
  return steps
}

/** The full prompt. Every value in it is a recommendation or a path on this computer; no secrets. */
export function transcriptionAgentPrompt(i: AgentPromptInput): string {
  const model = WHISPER_MODELS.find((m) => m.id === i.model)!
  const target = i.modelPath || join(i.platform, i.modelsDir, modelFilename(model.id))
  const toolsDir = join(i.platform, i.modelsDir.replace(/[\\/]models[\\/]?$/, ''), 'whisper')
  const program = i.program ?? 'orca-relay'
  const call = i.platform === 'win32' ? `& ${quote(i.platform, program)}` : quote(i.platform, program)
  const ffmpegArg = i.ffmpeg ? quote(i.platform, i.ffmpeg) : '<absolute path of ffmpeg>'
  const whisperArg = i.whisper ? quote(i.platform, i.whisper) : '<absolute path of whisper-cli>'
  const bot = quote(i.platform, i.botId)
  const language = quote(i.platform, i.language || 'auto')
  const apply = `${call} transcription --bot ${bot} set --ffmpeg ${ffmpegArg} --whisper ${whisperArg} --model ${quote(i.platform, target)} --language ${language} --enable`
  const steps = [
    ...installSteps(i.platform, i.ffmpeg, i.whisper, toolsDir),
    i.modelPath
      ? `Reuse the model already on disk: ${i.modelPath}. Do not download another one.`
      : `Download the model if ${target} does not exist yet: create its folder, download ${modelUrl(model.id)} to a temporary file in the same folder, check that it is exactly ${model.bytes} bytes with SHA-256 ${model.sha256}, then rename it to ${modelFilename(model.id)}. Delete the file and stop if the checksum differs.`,
    i.cli
      ? `Apply the settings (this restarts my relay and prints its transcription status; "ready": true means it works):\n\n${apply}\n\nIf it fails, read the error, fix the path it names and run it again.`
      : `My relay program (${program}) is too old for the \`transcription\` command. Stop here and tell me to update the relay from the Messenger Relay panel, then give me the three absolute paths so I can paste them under Settings > Transcription > Advanced.`,
    `Run ${call} transcription --bot ${bot} and tell me the result, what you installed and where.`
  ]
  return [
    `${i.botName}, this is me, your owner. Please set up voice note transcription for your Messenger Relay on this computer, end to end. I am asking for it, so do it now without asking me again unless something needs a decision or administrator rights. Use only the official sources below and change nothing else.`,
    '',
    'Recommended by the Messenger Relay panel:',
    `- Whisper model: ${model.label} (${size(model.bytes)}). ${i.reason}`,
    `- Spoken language: ${i.language || 'auto'}`,
    `- Model file: ${target}`,
    '',
    'Steps:',
    ...steps.map((s, n) => `${n + 1}. ${s}`),
    '',
    'Voice notes keep reaching you as audio while transcription is off, so nothing is lost meanwhile.'
  ].join('\n')
}
