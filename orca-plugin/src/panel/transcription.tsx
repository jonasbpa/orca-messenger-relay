/** @jsxImportSource preact */
import { useEffect, useState } from 'preact/hooks'
import type { TranscriptionEdit, TranscriptionHost, TranscriptionInfo } from '../protocol'
import type { ModelDownload } from '../transcription'
import { recommendWhisper, WHISPER_MODELS, type ModelGoal, type ModelId, type WhisperHardware } from '../transcription-models'
import type { Linked } from './logic'
import { Button, Card, ExternalLink, Field, Note, Pill, TextInput, useStore } from './ui'

const guide = 'https://github.com/jonasbpa/orca-messenger-relay/blob/main/docs/orca-setup.md'
const amount = (bytes: number) => bytes < 1024 ** 3
  ? `${Math.round(bytes / 1024 ** 2)} MiB`
  : `${(bytes / 1024 ** 3).toFixed(2)} GiB`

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
  const locked = !v.relay?.editable
  const env = v.relay?.settings.envManaged ?? []
  const status = t.ready ? 'Ready' : t.enabled === false ? 'Off' : 'Setup available'
  const hardware: WhisperHardware | null = host ? { ...host.hardware, accelerator } : null
  const advice = hardware ? recommendWhisper(hardware, language, goal, host?.files ?? [], modelPath) : null
  const choice = WHISPER_MODELS.find((m) => m.id === (chosen || advice?.id))
  const name = choice?.label ?? ''
  const destination = directory.trim() || host?.directory || ''
  const downloading = job.status === 'downloading'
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

  const startDownload = async () => {
    if (!choice || !destination || downloading) return
    setError('')
    try {
      showDownload(await s.transcriptionRequest('relay.downloadModel', botId, { model: choice.id, directory: destination }) as ModelDownload)
    } catch (e) {
      issue(e)
    }
  }

  const save = () => {
    const edit: TranscriptionEdit = {}
    if (!env.includes('RELAY_TRANSCRIPTION_ENABLED')) edit.enabled = true
    if (language && language !== t.language) edit.language = language
    if (local) {
      if (ffmpeg && ffmpeg !== t.ffmpeg) edit.ffmpeg = ffmpeg
      if (whisper && whisper !== t.whisper) edit.whisper = whisper
      if (modelPath && modelPath !== t.model) edit.model = modelPath
    }
    void s.saveSettings('transcription', { transcription: edit }, 'Transcription settings saved.')
  }

  return (
    <Card title="Transcription" icon="sparkle" extra={<Pill tone={t.ready ? 'ok' : 'off'}>{status}</Pill>}>
      <div class="stack">
        <p class="muted small">Voice notes are transcribed on the relay host. Audio still reaches the bot when transcription is off or unavailable.</p>
        {!local ? <Note tone="info">Install FFmpeg and Whisper.cpp and configure the model on the remote relay host. <ExternalLink href={guide}>Setup guide</ExternalLink></Note> : null}
        {local ? (
          <>
            <div class="row">
              <ExternalLink href="https://ffmpeg.org/download.html">FFmpeg downloads</ExternalLink>
              <ExternalLink href="https://github.com/ggml-org/whisper.cpp/releases">Whisper.cpp releases</ExternalLink>
            </div>
            <Field label="FFmpeg path" hint={t.ffmpegFound ? 'Detected on the relay host.' : 'Install FFmpeg or enter its absolute path.'}>
              <TextInput label="FFmpeg path" value={ffmpeg} onInput={setFfmpeg} disabled={locked || env.includes('RELAY_FFMPEG_BIN')} />
            </Field>
            <Field label="Whisper.cpp path" hint={t.whisperFound ? 'Detected on the relay host.' : 'Install whisper-cli or enter its absolute path.'}>
              <TextInput label="Whisper.cpp path" value={whisper} onInput={setWhisper} disabled={locked || env.includes('RELAY_WHISPER_BIN')} />
            </Field>
            <Field label="Model file" hint="Reuse a GGML model by entering its absolute path or selecting a detected file.">
              <TextInput label="Model file" value={modelPath} onInput={setModelPath} disabled={locked || env.includes('RELAY_WHISPER_MODEL')} />
            </Field>
            {host?.files.length ? (
              <select class="input" aria-label="Reuse a detected model" value={modelPath}
                disabled={locked || env.includes('RELAY_WHISPER_MODEL')} onChange={(e) => setModelPath(e.currentTarget.value)}>
                <option value="">Reuse a detected model</option>
                {host.files.map((f) => <option key={f.path} value={f.path}>{f.name} ({amount(f.bytes)})</option>)}
              </select>
            ) : null}
            <Field label="Model tradeoff">
              <select class="input" aria-label="Model tradeoff" value={goal} onChange={(e) => { setGoal(e.currentTarget.value as ModelGoal); choose('') }}>
                <option value="balanced">Balanced</option><option value="speed">Prefer speed</option><option value="quality">Prefer quality</option>
              </select>
            </Field>
            {advice ? (
              <div class="stack">
                <p class="muted small"><strong>{WHISPER_MODELS.find((m) => m.id === advice.id)?.label} recommended.</strong> {advice.reason}</p>
                {hardware?.usableMemoryBytes != null && hardware.cpuThreads != null ? (
                  <p class="muted small">{amount(hardware.usableMemoryBytes)} available for models · {hardware.cpuThreads} CPU threads
                    {hardware.accelerator ? ` · ${hardware.accelerator.backend} confirmed` : ' · CPU estimate'}</p>
                ) : null}
                {advice.path ? <Button small onClick={() => setModelPath(advice.path!)} disabled={locked || env.includes('RELAY_WHISPER_MODEL')}>Use installed model</Button> : null}
              </div>
            ) : null}
            <Field label="Download model">
              <select class="input" aria-label="Download model" value={choice?.id ?? ''} disabled={downloading}
                onChange={(e) => choose(e.currentTarget.value as ModelId)}>
                {!choice ? <option value="">Select a model</option> : null}
                {WHISPER_MODELS.map((m) => <option key={m.id} value={m.id}>{m.label} ({amount(m.bytes)})</option>)}
              </select>
            </Field>
            <Field label="Model folder" hint="Use the managed folder or enter a folder on this machine to inspect or save into.">
              <TextInput label="Model folder" placeholder={host?.directory ?? 'Absolute folder path'} value={directory}
                onInput={setDirectory} disabled={downloading} />
            </Field>
            <div class="row">
              <Button small disabled={checking || downloading} onClick={() => checkHost()}>Check host and folder</Button>
              <Button small disabled={checking || downloading || !t.modelFound || !t.whisperFound} onClick={() => checkHost(true)}>Check acceleration</Button>
            </div>
            {hardware?.availableDiskBytes != null ? <p class="muted small">{amount(hardware.availableDiskBytes)} free in the last checked folder.</p> : null}
            {downloading ? (
              <div class="row">
                <progress aria-label="Model download progress" value={job.received} max={job.total} />
                <Button small onClick={() => void s.transcriptionRequest('relay.cancelModelDownload', botId).then((j) => showDownload(j as ModelDownload), issue)}>Cancel download</Button>
              </div>
            ) : (
              <Button small icon="download" disabled={locked || !choice || !destination} onClick={startDownload}>
                Download {name || 'model'}
              </Button>
            )}
            {job.status === 'ready' ? <p class="muted small">Download verified. Save to use this model.</p> : null}
            {job.status === 'error' ? <Note tone="warn">{job.message}</Note> : null}
          </>
        ) : null}
        <Field label="Spoken language" hint="Use auto or a Whisper language code such as pt or en.">
          <TextInput label="Spoken language" value={language} onInput={setLanguage} disabled={locked || env.includes('RELAY_WHISPER_LANG')} />
        </Field>
        {error ? <Note tone="danger">{error}</Note> : null}
        <div class="row">
          <Button variant="primary" small busy="transcription" disabled={locked || downloading || !local && !t.modelFound} onClick={save}>Save transcription</Button>
          {t.enabled !== false ? (
            <Button small variant="ghost" disabled={locked || env.includes('RELAY_TRANSCRIPTION_ENABLED')} busy="transcription"
              onClick={() => s.saveSettings('transcription', { transcription: { enabled: false } }, t.ready ? 'Transcription is off.' : 'Transcription skipped.')}>
              {t.ready ? 'Turn off' : 'Skip'}
            </Button>
          ) : null}
        </div>
      </div>
    </Card>
  )
}
