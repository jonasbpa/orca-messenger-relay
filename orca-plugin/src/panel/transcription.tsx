/** @jsxImportSource preact */
import { useEffect, useState } from 'preact/hooks'
import type { TranscriptionEdit, TranscriptionHost, TranscriptionInfo } from '../protocol'
import type { ModelDownload } from '../transcription'
import { recommendWhisper, WHISPER_MODELS, type ModelGoal, type ModelId, type WhisperHardware } from '../transcription-models'
import { transcriptionAgentPrompt } from '../transcription-prompt'
import type { Linked } from './logic'
import { Button, Card, Disclosure, ExternalLink, Field, Note, Pill, Select, Steps, TextInput, useStore } from './ui'

const guide = 'https://github.com/jonasbpa/orca-messenger-relay/blob/main/docs/orca-setup.md'
const amount = (bytes: number) => bytes < 1024 ** 3
  ? `${Math.round(bytes / 1024 ** 2)} MiB`
  : `${(bytes / 1024 ** 3).toFixed(2)} GiB`
const GOALS: { value: ModelGoal; label: string }[] = [
  { value: 'balanced', label: 'Balanced' },
  { value: 'speed', label: 'Prefer speed' },
  { value: 'quality', label: 'Prefer quality' }
]

export function OptionalTranscription({ v }: { v: Linked }) {
  const s = useStore()
  const t = v.relay?.transcription
  if (!t || t.ready || t.enabled !== null || !v.relay?.editable) return null
  return (
    <Card title="Transcription" icon="sparkle" extra={<Pill tone="off">Optional</Pill>}>
      <div class="stack">
        <p class="muted">Recommended if you send voice notes. Transcribe them on the relay host.</p>
        <div class="row">
          <Button small onClick={() => s.setTab('settings')}>Set up transcription</Button>
          <Button small variant="ghost" busy="transcription" disabled={v.relay.settings.envManaged.includes('RELAY_TRANSCRIPTION_ENABLED')}
            onClick={() => s.saveSettings('transcription', { transcription: { enabled: false } }, 'Transcription skipped.')}>
            Skip
          </Button>
        </div>
      </div>
    </Card>
  )
}

export function Transcription({ v, t }: { v: Linked; t: TranscriptionInfo }) {
  const s = useStore()
  const local = v.link.kind === 'local'
  const botId = v.bot.id
  const [ffmpeg, setFfmpeg] = useState(t.ffmpeg ?? '')
  const [whisper, setWhisper] = useState(t.whisper ?? '')
  const [modelPath, setModelPath] = useState(t.model ?? '')
  const [language, setLanguage] = useState(t.language)
  const [directory, setDirectory] = useState('')
  const [host, setHost] = useState<TranscriptionHost | null>(null)
  const [goal, setGoal] = useState<ModelGoal>('balanced')
  const [chosen, choose] = useState<ModelId | ''>('')
  const [job, setJob] = useState<ModelDownload>({ status: 'idle' })
  const [accelerator, setAccelerator] = useState<WhisperHardware['accelerator']>()
  const [error, setError] = useState('')
  const [checking, setChecking] = useState(false)
  /** Turn transcription on once the download the main button started is verified. */
  const [enableAfter, setEnableAfter] = useState(false)
  const locked = !v.relay?.editable
  const env = v.relay?.settings.envManaged ?? []
  const status = t.ready ? 'Ready' : t.enabled === false ? 'Off' : 'Not set up'
  const hardware: WhisperHardware | null = host ? { ...host.hardware, accelerator } : null
  const advice = hardware ? recommendWhisper(hardware, language, goal, host?.files ?? [], modelPath) : null
  const choice = WHISPER_MODELS.find((m) => m.id === (chosen || advice?.id))
  const recommended = WHISPER_MODELS.find((m) => m.id === advice?.id)
  const destination = directory.trim() || host?.directory || ''
  const downloading = job.status === 'downloading'
  const tools = t.ffmpegFound && t.whisperFound
  const modelLocked = locked || env.includes('RELAY_WHISPER_MODEL')
  const issue = (e: unknown) => setError(e instanceof Error ? e.message : String(e))

  const showDownload = (next: ModelDownload) => {
    setJob(next)
    if (next.status === 'ready') setModelPath(next.path)
  }

  useEffect(() => {
    if (!local) return
    let active = true
    void s.transcriptionRequest('relay.transcriptionHost', botId)
      .then((value) => { if (active) setHost(value as TranscriptionHost) }, (e) => { if (active) issue(e) })
    void s.transcriptionRequest('relay.modelDownload', botId)
      .then((value) => { if (active) showDownload(value as ModelDownload) }, () => {})
    return () => { active = false }
  }, [botId, local])

  useEffect(() => {
    if (!downloading) return
    let active = true
    let timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      try {
        const next = (await s.transcriptionRequest('relay.modelDownload', botId)) as ModelDownload
        if (!active) return
        showDownload(next)
        if (next.status === 'downloading') timer = setTimeout(poll, 800)
      } catch (e) {
        if (active) {
          issue(e)
          timer = setTimeout(poll, 2500)
        }
      }
    }
    timer = setTimeout(poll, 800)
    return () => { active = false; clearTimeout(timer) }
  }, [botId, downloading])

  const save = (over: { model?: string; enable?: boolean } = {}) => {
    const edit: TranscriptionEdit = {}
    const enable = over.enable ?? true
    if (enable && !env.includes('RELAY_TRANSCRIPTION_ENABLED')) edit.enabled = true
    if (language && language !== t.language) edit.language = language
    if (local) {
      const model = over.model ?? modelPath
      if (ffmpeg && ffmpeg !== t.ffmpeg) edit.ffmpeg = ffmpeg
      if (whisper && whisper !== t.whisper) edit.whisper = whisper
      if (model && model !== t.model) edit.model = model
    }
    if (!Object.keys(edit).length) return Promise.resolve(true)
    const done = edit.enabled ? 'Transcription is on.' : 'Transcription settings saved.'
    return s.saveSettings('transcription', { transcription: edit }, done)
  }

  // The main button's download finished: use the model at once (and turn on when the programs are there).
  useEffect(() => {
    if (!enableAfter || job.status === 'downloading' || job.status === 'idle') return
    setEnableAfter(false)
    if (job.status === 'ready') void save({ model: job.path, enable: tools })
  }, [enableAfter, job.status])

  const checkHost = async (gpu = false) => {
    setChecking(true)
    setError('')
    try {
      if (gpu) {
        const found = await s.transcriptionRequest('relay.transcriptionAcceleration', botId) as WhisperHardware['accelerator'] | null
        setAccelerator(found ?? undefined)
        if (!found) s.toast('info', 'Acceleration was not confirmed. Model advice uses the CPU.')
      } else {
        setHost(await s.transcriptionRequest('relay.transcriptionHost', botId, directory ? { directory } : {}) as TranscriptionHost)
      }
    } catch (e) {
      issue(e)
    } finally {
      setChecking(false)
    }
  }

  const download = async (id: ModelId | undefined, thenEnable: boolean) => {
    if (!id || !destination || downloading) return
    setError('')
    try {
      showDownload(await s.transcriptionRequest('relay.downloadModel', botId, { model: id, directory: destination }) as ModelDownload)
      setEnableAfter(thenEnable)
    } catch (e) {
      issue(e)
    }
  }

  const copyPrompt = () => {
    if (!host || !advice) return
    void s.copyAgentPrompt(transcriptionAgentPrompt({
      botName: v.bot.name,
      botId,
      platform: host.agent?.platform ?? 'linux',
      program: host.agent?.program ?? null,
      cli: host.agent?.cli ?? false,
      model: advice.id,
      reason: advice.reason,
      modelPath: advice.path ?? (t.modelFound ? t.model : null),
      modelsDir: host.directory,
      language: language || 'auto',
      ffmpeg: t.ffmpegFound ? t.ffmpeg : null,
      whisper: t.whisperFound ? t.whisper : null
    }))
  }

  // One path: reuse an installed model or download the recommended one, then turn on.
  const installed = advice?.path ?? (t.modelFound ? t.model : null)
  const primary = t.ready ? null : installed ? (
    <Button variant="primary" small busy="transcription" disabled={locked || downloading || !tools}
      onClick={() => { if (advice?.path) setModelPath(advice.path); void save({ model: installed }) }}>
      Turn on transcription
    </Button>
  ) : (
    <Button variant="primary" small icon="download" disabled={locked || modelLocked || downloading || !recommended || !destination}
      onClick={() => download(recommended?.id, true)}>
      {recommended ? `Download ${recommended.label}${tools ? ' and turn on' : ''}` : 'Checking this computer…'}
    </Button>
  )

  return (
    <Card title="Transcription" icon="sparkle" extra={<Pill tone={t.ready ? 'ok' : 'off'}>{status}</Pill>}>
      <div class="stack">
        <p class="muted small">Voice notes are transcribed on the relay host. Audio still reaches the bot when transcription is off or unavailable.</p>
        {!local ? <Note tone="info">Install FFmpeg and Whisper.cpp and configure the model on the remote relay host. <ExternalLink href={guide}>Setup guide</ExternalLink></Note> : null}
        {local ? (
          <>
            <Steps steps={[
              { done: t.ffmpegFound, title: t.ffmpegFound ? 'FFmpeg found' : 'Install FFmpeg' },
              { done: t.whisperFound, title: t.whisperFound ? 'Whisper.cpp found' : 'Install Whisper.cpp' },
              { done: t.modelFound || !!installed, title: t.modelFound || installed ? 'Model ready' : 'Download a model' },
              { done: t.ready, title: t.ready ? 'Transcription on' : 'Turn on' }
            ]} />
            {!t.ready && !tools ? (
              <Note tone="warn">
                {!t.ffmpegFound && !t.whisperFound ? 'FFmpeg and Whisper.cpp are' : !t.ffmpegFound ? 'FFmpeg is' : 'Whisper.cpp is'} not installed on this computer.
                Install {t.ffmpegFound ? 'it' : 'FFmpeg'} from the links below, or copy the prompt and let an agent do the whole setup.
              </Note>
            ) : null}
            {recommended && advice && !t.ready ? (
              <p class="small"><strong>Recommended: {recommended.label}</strong> <span class="muted">({amount(recommended.bytes)}). {advice.reason}</span></p>
            ) : null}
            {downloading ? (
              <div class="row">
                <progress aria-label="Model download progress" value={job.received} max={job.total} />
                <span class="muted small">{amount(job.received)} of {amount(job.total)}</span>
                <Button small onClick={() => { setEnableAfter(false); void s.transcriptionRequest('relay.cancelModelDownload', botId).then((j) => showDownload(j as ModelDownload), issue) }}>Cancel</Button>
              </div>
            ) : null}
            {job.status === 'error' ? <Note tone="warn">{job.message}</Note> : null}
            <div class="row">
              {primary}
              <Button small icon="copy" disabled={!host || !advice} onClick={copyPrompt}>Copy prompt for an agent</Button>
              {t.enabled !== false ? (
                <Button small variant="ghost" disabled={locked || env.includes('RELAY_TRANSCRIPTION_ENABLED')} busy="transcription"
                  onClick={() => s.saveSettings('transcription', { transcription: { enabled: false } }, t.ready ? 'Transcription is off.' : 'Transcription skipped.')}>
                  {t.ready ? 'Turn off' : 'Skip'}
                </Button>
              ) : null}
            </div>
            {!tools ? (
              <div class="row">
                {!t.ffmpegFound ? <ExternalLink href="https://ffmpeg.org/download.html">FFmpeg downloads</ExternalLink> : null}
                {!t.whisperFound ? <ExternalLink href="https://github.com/ggml-org/whisper.cpp/releases">Whisper.cpp releases</ExternalLink> : null}
              </div>
            ) : null}
            <Disclosure icon="settings" title="Advanced">
              <Field label="Model tradeoff">
                <Select label="Model tradeoff" value={goal} options={GOALS} onChange={(g) => { setGoal(g); choose('') }} />
              </Field>
              {hardware?.usableMemoryBytes != null && hardware.cpuThreads != null ? (
                <p class="muted small">{amount(hardware.usableMemoryBytes)} available for models · {hardware.cpuThreads} CPU threads
                  {hardware.accelerator ? ` · ${hardware.accelerator.backend} confirmed` : ' · CPU estimate'}</p>
              ) : null}
              <Field label="Download another model">
                <Select label="Download model" value={choice?.id ?? ''} disabled={downloading} placeholder="Select a model"
                  options={WHISPER_MODELS.map((m) => ({ value: m.id, label: m.id === advice?.id ? `${m.label} (recommended)` : m.label, detail: amount(m.bytes) }))}
                  onChange={choose} />
              </Field>
              <Field label="Model folder" hint="The managed folder, or a folder on this machine to inspect or save into.">
                <TextInput label="Model folder" placeholder={host?.directory ?? 'Absolute folder path'} value={directory}
                  onInput={setDirectory} disabled={downloading} />
              </Field>
              <div class="row">
                <Button small icon="download" disabled={locked || modelLocked || downloading || !choice || !destination} onClick={() => download(choice?.id, false)}>
                  Download {choice?.label ?? 'model'}
                </Button>
                <Button small disabled={checking || downloading} onClick={() => checkHost()}>Check folder</Button>
                <Button small disabled={checking || downloading || !t.modelFound || !t.whisperFound} onClick={() => checkHost(true)}>Check acceleration</Button>
              </div>
              {hardware?.availableDiskBytes != null ? <p class="muted small">{amount(hardware.availableDiskBytes)} free in the last checked folder.</p> : null}
              {host?.files.length ? (
                <Field label="Detected models">
                  <Select label="Reuse a detected model" value={host.files.some((f) => f.path === modelPath) ? modelPath : ''} disabled={modelLocked}
                    placeholder="Reuse a detected model"
                    options={host.files.map((f) => ({ value: f.path, label: f.name, detail: amount(f.bytes) }))} onChange={setModelPath} />
                </Field>
              ) : null}
              <Field label="Model file" hint="Absolute path of a GGML model (ggml-*.bin).">
                <TextInput label="Model file" value={modelPath} onInput={setModelPath} mono disabled={modelLocked} />
              </Field>
              <Field label="FFmpeg path" hint={t.ffmpegFound ? 'Detected on the relay host.' : 'Install FFmpeg or enter its absolute path.'}>
                <TextInput label="FFmpeg path" value={ffmpeg} onInput={setFfmpeg} mono disabled={locked || env.includes('RELAY_FFMPEG_BIN')} />
              </Field>
              <Field label="Whisper.cpp path" hint={t.whisperFound ? 'Detected on the relay host.' : 'Install whisper-cli or enter its absolute path.'}>
                <TextInput label="Whisper.cpp path" value={whisper} onInput={setWhisper} mono disabled={locked || env.includes('RELAY_WHISPER_BIN')} />
              </Field>
              <Field label="Spoken language" hint="auto, or a Whisper language code such as pt or en.">
                <TextInput label="Spoken language" value={language} onInput={setLanguage} disabled={locked || env.includes('RELAY_WHISPER_LANG')} />
              </Field>
              <div class="row">
                <Button small busy="transcription" disabled={locked || downloading} onClick={() => void save({ enable: tools && (t.modelFound || !!modelPath) })}>
                  Save advanced settings
                </Button>
              </div>
            </Disclosure>
          </>
        ) : (
          <>
            <Field label="Spoken language" hint="auto, or a Whisper language code such as pt or en.">
              <TextInput label="Spoken language" value={language} onInput={setLanguage} disabled={locked || env.includes('RELAY_WHISPER_LANG')} />
            </Field>
            <div class="row">
              <Button variant="primary" small busy="transcription" disabled={locked || !t.modelFound} onClick={() => void save()}>Save transcription</Button>
              {t.enabled !== false ? (
                <Button small variant="ghost" disabled={locked || env.includes('RELAY_TRANSCRIPTION_ENABLED')} busy="transcription"
                  onClick={() => s.saveSettings('transcription', { transcription: { enabled: false } }, t.ready ? 'Transcription is off.' : 'Transcription skipped.')}>
                  {t.ready ? 'Turn off' : 'Skip'}
                </Button>
              ) : null}
            </div>
          </>
        )}
        {error ? <Note tone="danger">{error}</Note> : null}
      </div>
    </Card>
  )
}
