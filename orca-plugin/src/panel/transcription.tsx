/** @jsxImportSource preact */
import { useEffect, useState } from 'preact/hooks'
import type { TranscriptionEdit, TranscriptionHost, TranscriptionInfo } from '../protocol'
import type { ModelDownload, PathCheck, PathKind } from '../transcription'
import { recommendWhisper, WHISPER_MODELS, type ModelGoal, type ModelId, type WhisperHardware } from '../transcription-models'
import { transcriptionAgentPrompt } from '../transcription-prompt'
import { languageOptions, toolStatus, type Linked } from './logic'
import { Button, Card, Disclosure, ExternalLink, Field, Icon, Note, Pill, Select, Steps, TextInput, useAutosave, useStore } from './ui'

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

const LABELS: Record<PathKind, string> = { ffmpeg: 'FFmpeg', whisper: 'Whisper.cpp', model: 'Model' }


/** A program or model path with the system's file dialog and a check before it is used. */
function PathField({ kind, label, botId, value, onChange, onUse, status, disabled }: {
  kind: PathKind
  label: string
  botId: string
  value: string
  onChange: (path: string) => void
  onUse: (path: string) => Promise<boolean>
  status?: string
  disabled?: boolean
}) {
  const s = useStore()
  const [busy, setBusy] = useState<'' | 'pick' | 'check'>('')
  const [result, setResult] = useState<PathCheck | null>(null)
  const check = async (path: string) => {
    setBusy('check')
    setResult(null)
    try {
      const r = await s.transcriptionRequest('relay.checkTranscriptionPath', botId, { kind, path }) as PathCheck
      if (r.ok) {
        onChange(r.path)
        const saved = await onUse(r.path)
        setResult(saved ? r : { ok: false, message: `${r.detail}, but the relay did not save it: see the message at the top.` })
      } else {
        setResult(r)
      }
    } catch (e) {
      setResult({ ok: false, message: e instanceof Error ? e.message : String(e) })
    } finally {
      setBusy('')
    }
  }
  const pick = async () => {
    setBusy('pick')
    setResult(null)
    try {
      const r = await s.transcriptionRequest('relay.pickTranscriptionPath', botId, { kind }) as { path: string | null; supported: boolean }
      setBusy('')
      if (!r.supported) {
        s.toast('info', 'This computer has no file dialog Orca can open. Paste the path instead.')
      } else if (r.path) {
        onChange(r.path)
        await check(r.path)
      }
    } catch (e) {
      setResult({ ok: false, message: e instanceof Error ? e.message : String(e) })
    } finally {
      setBusy('')
    }
  }
  const message = result ? (result.ok ? null : result.message) : null
  return (
    <div class={`field${message ? ' has-error' : ''}`}>
      <span class="field-label">{label}</span>
      <div class="input-row">
        <TextInput label={label} value={value} mono disabled={disabled || !!busy} onInput={(p) => { onChange(p); setResult(null) }}
          onEnter={() => void check(value)} placeholder={kind === 'model' ? 'Absolute path of ggml-*.bin' : 'Absolute path, or the folder that holds it'} />
        <Button small disabled={disabled || !!busy} onClick={pick}>{busy === 'pick' ? 'Choosing…' : 'Choose…'}</Button>
        <Button small variant="primary" disabled={disabled || !!busy || !value.trim()} onClick={() => check(value)}>
          {busy === 'check' ? 'Checking…' : 'Check and use'}
        </Button>
      </div>
      {result?.ok ? <span class="field-ok"><Icon name="check" size={13} />{result.detail}. Saved to the relay.</span> : null}
      {message ? <span class="field-error"><Icon name="alert" size={13} />{message}</span> : null}
      {!result && status ? <span class="field-hint">{status}</span> : null}
    </div>
  )
}

export function Transcription({ v, t }: { v: Linked; t: TranscriptionInfo }) {
  const s = useStore()
  const local = v.link.kind === 'local'
  const botId = v.bot.id
  const [ffmpeg, setFfmpeg] = useState(t.ffmpeg ?? (t.ffmpegConfigured && /[\\/]/.test(t.ffmpegConfigured) ? t.ffmpegConfigured : ''))
  const [whisper, setWhisper] = useState(t.whisper ?? t.whisperConfigured ?? '')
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

  // The tradeoff and the model folder are the panel's own choices: kept per bot.
  useEffect(() => {
    let active = true
    void s.pref('transcription-goal', botId).then((g) => {
      if (active && (g === 'balanced' || g === 'speed' || g === 'quality')) setGoal(g)
    })
    void s.pref('model-folder', botId).then((d) => { if (active && d) setDirectory(d) })
    return () => { active = false }
  }, [botId])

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
    // Program paths are saved only once checked (PathField): an unchecked one would make the
    // relay refuse the whole edit.
    if (local && over.model && over.model !== t.model) edit.model = over.model
    if (!Object.keys(edit).length) return Promise.resolve(true)
    const done = edit.enabled ? 'Transcription is on.' : 'Transcription settings saved.'
    return s.saveSettings('transcription', { transcription: edit }, done, botId)
  }

  // The main button's download finished: use the model at once (and turn on when the programs are there).
  useEffect(() => {
    if (!enableAfter || job.status === 'downloading' || job.status === 'idle') return
    setEnableAfter(false)
    if (job.status === 'ready') void save({ model: job.path, enable: tools })
  }, [enableAfter, job.status])

  const usePath = (kind: PathKind, path: string) => {
    const ready = { ffmpeg: t.ffmpegFound, whisper: t.whisperFound, model: t.modelFound, [kind]: true }
    const edit: TranscriptionEdit = { [kind]: path }
    if (ready.ffmpeg && ready.whisper && ready.model && !env.includes('RELAY_TRANSCRIPTION_ENABLED')) edit.enabled = true
    return s.saveSettings('transcription', { transcription: edit }, edit.enabled ? 'Transcription is on.' : `${LABELS[kind]} path saved.`, botId)
  }
  // Both save a moment after the last pick; the field shows a small mark when it is saved.
  const languageSave = useAutosave(async (code: string) => {
    const ok = await s.saveSettings('transcription', { transcription: { language: code } }, '', botId)
    // A refused change shows the language the relay keeps.
    if (!ok) setLanguage((current) => current === code ? t.language : current)
    return ok
  })
  const goalSave = useAutosave(async (g: ModelGoal) => {
    await s.setPref('transcription-goal', botId, g)
    return true
  }, 300)
  const saveLanguage = (code: string) => {
    setLanguage(code)
    languageSave.schedule(code)
  }
  const saveGoal = (g: ModelGoal) => {
    setGoal(g)
    choose('')
    goalSave.schedule(g)
  }
  /** A chosen model folder: kept, inspected, and its best model used at once (the model step is then done). */
  const applyFolder = async (folder: string) => {
    const dir = folder.trim()
    if (!dir) return
    setDirectory(dir)
    setChecking(true)
    setError('')
    try {
      const next = await s.transcriptionRequest('relay.transcriptionHost', botId, { directory: dir }) as TranscriptionHost
      setHost(next)
      void s.setPref('model-folder', botId, dir)
      const inside = next.files.filter((f) => f.path.toLowerCase().startsWith(next.directory.toLowerCase()))
      const best = recommendWhisper({ ...next.hardware, accelerator }, language, goal, inside, modelPath).path ?? inside[0]?.path
      if (best) {
        setModelPath(best)
        await usePath('model', best)
      } else {
        s.toast('info', 'No Whisper model in this folder yet: Download saves into it.')
      }
    } catch (e) {
      issue(e)
    } finally {
      setChecking(false)
    }
  }
  const chooseFolder = async () => {
    try {
      const r = await s.transcriptionRequest('relay.pickTranscriptionPath', botId, { kind: 'folder' }) as { path: string | null; supported: boolean }
      if (!r.supported) s.toast('info', 'This computer has no file dialog Orca can open. Paste the path instead.')
      else if (r.path) await applyFolder(r.path)
    } catch (e) {
      issue(e)
    }
  }
  const ffmpegState = toolStatus(t, 'ffmpeg')
  const whisperState = toolStatus(t, 'whisper')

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
      onClick={() => { if (advice?.path) setModelPath(advice.path); void save({ model: installed ?? undefined }) }}>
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
              { done: t.ffmpegFound, title: t.ffmpegFound ? 'FFmpeg found' : 'Install FFmpeg or choose it' },
              { done: t.whisperFound, title: t.whisperFound ? 'Whisper.cpp found' : 'Install Whisper.cpp or choose it' },
              { done: t.modelFound || !!installed, title: t.modelFound || installed ? 'Model ready' : 'Download a model' },
              { done: t.ready, title: t.ready ? 'Transcription on' : 'Turn on' }
            ]} />
            {!t.ready && !tools ? (
              <Note tone="warn">
                {[ffmpegState, whisperState].filter((x) => !x.found).map((x) => x.text).join(' ')} Choose the program below, install it from the
                links, or copy the prompt and let an agent do the whole setup.
              </Note>
            ) : null}
            {!t.ready && !t.ffmpegFound ? (
              <PathField kind="ffmpeg" label="FFmpeg (ffmpeg)" botId={botId} value={ffmpeg} onChange={setFfmpeg}
                onUse={(p) => usePath('ffmpeg', p)} disabled={locked || env.includes('RELAY_FFMPEG_BIN')} />
            ) : null}
            {!t.ready && !t.whisperFound ? (
              <PathField kind="whisper" label="Whisper.cpp (whisper-cli)" botId={botId} value={whisper} onChange={setWhisper}
                onUse={(p) => usePath('whisper', p)} disabled={locked || env.includes('RELAY_WHISPER_BIN')} />
            ) : null}
            {!t.ready && !t.modelFound && !installed ? (
              <PathField kind="model" label="Or use a model file you have" botId={botId} value={modelPath} onChange={setModelPath}
                onUse={(p) => usePath('model', p)} disabled={modelLocked || downloading} />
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
              <Field label="Model tradeoff" saved={goalSave.state}>
                <Select label="Model tradeoff" value={goal} options={GOALS} onChange={saveGoal} />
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
              <Field label="Model folder" hint="The managed folder, or a folder on this machine with your models: its best model is used at once, and downloads go there.">
                <div class="input-row">
                  <TextInput label="Model folder" placeholder={host?.directory ?? 'Absolute folder path'} value={directory}
                    onInput={setDirectory} onEnter={() => void applyFolder(directory)} disabled={downloading || checking} mono />
                  <Button small disabled={downloading || checking || modelLocked} onClick={chooseFolder}>Choose…</Button>
                </div>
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
              <PathField kind="model" label="Model file" botId={botId} value={modelPath} onChange={setModelPath}
                onUse={(p) => usePath('model', p)} disabled={modelLocked || downloading} status={t.model ? `In use: ${t.model}` : undefined} />
              <PathField kind="ffmpeg" label="FFmpeg path" botId={botId} value={ffmpeg} onChange={setFfmpeg} status={ffmpegState.text}
                onUse={(p) => usePath('ffmpeg', p)} disabled={locked || env.includes('RELAY_FFMPEG_BIN')} />
              <PathField kind="whisper" label="Whisper.cpp path" botId={botId} value={whisper} onChange={setWhisper} status={whisperState.text}
                onUse={(p) => usePath('whisper', p)} disabled={locked || env.includes('RELAY_WHISPER_BIN')} />
              <Field label="Spoken language" saved={languageSave.state}>
                <Select label="Spoken language" value={language} options={languageOptions(language)} onChange={saveLanguage}
                  disabled={locked || !!s.state.busy || env.includes('RELAY_WHISPER_LANG')} />
              </Field>
            </Disclosure>
          </>
        ) : (
          <>
            <Field label="Spoken language" saved={languageSave.state}>
              <Select label="Spoken language" value={language} options={languageOptions(language)} onChange={saveLanguage}
                disabled={locked || !!s.state.busy || env.includes('RELAY_WHISPER_LANG')} />
            </Field>
            <div class="row">
              {!t.ready ? <Button variant="primary" small busy="transcription" disabled={locked || !t.modelFound} onClick={() => void save()}>Turn on transcription</Button> : null}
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
