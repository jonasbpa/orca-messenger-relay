import { assert, test } from 'orca/testing'
import { modelUrl, WHISPER_MODELS } from './transcription-models'
import { transcriptionAgentPrompt, type AgentPromptInput } from './transcription-prompt'

const base: AgentPromptInput = {
  botName: 'Nova',
  botId: 'bot-1',
  platform: 'win32',
  program: 'C:\\Users\\u\\AppData\\Local\\orca-relay\\bin\\orca-relay.exe',
  cli: true,
  model: 'large-v3-turbo',
  reason: 'Fits this host.',
  modelsDir: 'C:\\Users\\u\\AppData\\Roaming\\orca-relay\\data\\models',
  language: 'auto'
}

test('the agent prompt carries the recommendation, a checked download and the relay command', () => {
  const p = transcriptionAgentPrompt(base)
  const turbo = WHISPER_MODELS.find((m) => m.id === 'large-v3-turbo')!
  assert.match(p, /^Nova, this is me, your owner\./)
  assert.match(p, /Whisper model: Large v3 Turbo \(1\.51 GiB\)\. Fits this host\./)
  assert.ok(p.includes(modelUrl('large-v3-turbo')))
  assert.ok(p.includes(turbo.sha256) && p.includes(String(turbo.bytes)))
  assert.ok(p.includes('winget install --id Gyan.FFmpeg'))
  assert.ok(p.includes('whisper-bin-x64.zip'))
  assert.ok(p.includes('C:\\Users\\u\\AppData\\Roaming\\orca-relay\\data\\whisper'))
  assert.ok(p.includes("& 'C:\\Users\\u\\AppData\\Local\\orca-relay\\bin\\orca-relay.exe' transcription --bot 'bot-1' set " +
    '--ffmpeg <absolute path of ffmpeg> --whisper <absolute path of whisper-cli> ' +
    "--model 'C:\\Users\\u\\AppData\\Roaming\\orca-relay\\data\\models\\ggml-large-v3-turbo.bin' --language 'auto' --enable"))
})

test('the PowerShell command preserves literal Windows paths and bot IDs', () => {
  const p = transcriptionAgentPrompt({ ...base, botId: "bot '$id'", modelPath: "C:\\O'Brien\\$models\\`model.bin" })
  assert.ok(p.includes("--bot 'bot ''$id''' set"))
  assert.ok(p.includes("--model 'C:\\O''Brien\\$models\\`model.bin'"))
  const curly = transcriptionAgentPrompt({ ...base, modelPath: 'C:\\O\u2019Brien\\what?.bin' })
  assert.ok(curly.includes("--model 'C:\\O\u2019\u2019Brien\\what?.bin'"))
})

test('installed programs and models are reused; an old relay is reported instead of driven', () => {
  const p = transcriptionAgentPrompt({
    ...base, platform: 'linux', program: '/opt/orca-relay', modelsDir: '/home/u/.local/share/orca-relay/models',
    ffmpeg: '/usr/bin/ffmpeg', whisper: '/usr/local/bin/whisper-cli', modelPath: '/models/ggml-base.bin', model: 'base', language: 'pt'
  })
  assert.ok(p.includes('FFmpeg is already installed at /usr/bin/ffmpeg'))
  assert.ok(p.includes('Reuse the model already on disk: /models/ggml-base.bin'))
  assert.equal(p.includes('huggingface.co'), false)
  assert.ok(p.includes("'/opt/orca-relay' transcription --bot 'bot-1' set --ffmpeg '/usr/bin/ffmpeg' --whisper '/usr/local/bin/whisper-cli' --model '/models/ggml-base.bin' --language 'pt' --enable"))
  const old = transcriptionAgentPrompt({ ...base, cli: false })
  assert.match(old, /too old for the `transcription` command/)
  assert.equal(old.includes('--enable'), false)
})
