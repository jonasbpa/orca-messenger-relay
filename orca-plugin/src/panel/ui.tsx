/** @jsxImportSource preact */
// The panel's shared components: icons, status dots, buttons that spin while their action runs,
// cards, notes, fields (a secret field that checks what is pasted), switches, choices, setup
// steps, the QR card and the empty, loading and error states. Styled in styles.ts from Orca's
// theme variables only.
import { createContext, type ComponentChildren } from 'preact'
import { useContext, useEffect, useRef, useState } from 'preact/hooks'
import { ICONS, MARKS } from './icons'
import type { ManifestIcon } from '../protocol'
import type { Health } from './logic'
import type { SaveState, Store } from './store'

export const StoreContext = createContext<Store | null>(null)

export function useStore(): Store {
  const s = useContext(StoreContext)
  if (!s) throw new Error('no store')
  return s
}

export type Tone = Health['tone']

export function Icon({ name, size = 16, label, class: cls }: { name: string; size?: number; label?: string; class?: string }) {
  const shapes = ICONS[name] ?? ICONS.info
  return (
    <svg
      class={`icon${cls ? ` ${cls}` : ''}`}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width={2}
      stroke-linecap="round"
      stroke-linejoin="round"
      {...(label ? { role: 'img', 'aria-label': label } : { 'aria-hidden': 'true' })}
    >
      {shapes.map((s, i) =>
        s.circle ? <circle key={i} cx={s.circle[0]} cy={s.circle[1]} r={s.circle[2]} /> : <path key={i} d={s.d} fill={s.fill ? 'currentColor' : undefined} />
      )}
    </svg>
  )
}

/** A channel's mark: a round badge in its colour (`custom` for a connector of your own). An icon
 *  a connector declares goes on a square, so none passes for a built-in channel. */
export function Mark({ channel, icon, size = 20 }: { channel: string; icon?: ManifestIcon | null; size?: number }) {
  const own = icon ? { color: icon.color ?? MARKS.custom.color, glyph: icon.path, filled: !!icon.filled } : null
  const m = own ?? MARKS[channel] ?? MARKS.custom
  // A connector draws on the whole grid, so its icon shrinks to fit inside the badge.
  const fit = own ? 'translate(12 12) scale(.6) translate(-12 -12)' : undefined
  return (
    <svg class="mark" width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
      {own ? <rect width={24} height={24} rx={6} fill={m.color} /> : <circle cx={12} cy={12} r={12} fill={m.color} />}
      {m.filled ? (
        <path d={m.glyph} transform={fit} fill="#fff" fill-rule="evenodd" />
      ) : (
        <path d={m.glyph} transform={fit} fill="none" stroke="#fff" stroke-width={own ? 2.4 : 1.8} stroke-linecap="round" stroke-linejoin="round" />
      )}
    </svg>
  )
}

/** A small label next to a title, in a tone. */
export type Badge = { text: string; tone?: 'ok' | 'neutral' | 'warn' }
export const Tag = ({ text, tone = 'ok' }: Badge) => <span class={`badge badge-${tone}`}>{text}</span>

export const Dot = ({ tone }: { tone: Tone }) => <span class={`dot dot-${tone}`} aria-hidden="true" />

export const Pill = ({ tone, children }: { tone: Tone; children: ComponentChildren }) => (
  <span class={`pill pill-${tone}`}>
    <Dot tone={tone} />
    {children}
  </span>
)

export const Spinner = ({ small }: { small?: boolean }) => <span class={`spinner${small ? ' spinner-sm' : ''}`} aria-hidden="true" />

type ButtonProps = {
  children?: ComponentChildren
  icon?: string
  variant?: 'primary' | 'secondary' | 'ghost' | 'danger'
  /** The store action key: the button spins while it runs, the others wait. */
  busy?: string
  disabled?: boolean
  small?: boolean
  title?: string
  onClick: () => unknown
}

export function Button({ children, icon, variant = 'secondary', busy, disabled, small, title, onClick }: ButtonProps) {
  const s = useStore()
  const running = !!busy && s.state.busy === busy
  const blocked = disabled || (!!s.state.busy && !running)
  return (
    <button
      type="button"
      class={`btn btn-${variant}${small ? ' btn-sm' : ''}${running ? ' is-busy' : ''}`}
      disabled={blocked || running}
      title={title}
      aria-busy={running ? 'true' : undefined}
      onClick={() => void onClick()}
    >
      {running ? <Spinner /> : icon ? <Icon name={icon} /> : null}
      {children ? <span>{children}</span> : null}
    </button>
  )
}

export function IconButton({ icon, label, busy, onClick }: { icon: string; label: string; busy?: string; onClick: () => unknown }) {
  const s = useStore()
  const running = !!busy && s.state.busy === busy
  return (
    <button type="button" class="icon-btn" title={label} aria-label={label} disabled={!!s.state.busy} onClick={() => void onClick()}>
      {running ? <Spinner /> : <Icon name={icon} />}
    </button>
  )
}

export function Card({ title, icon, extra, children }: { title?: string; icon?: string; extra?: ComponentChildren; children: ComponentChildren }) {
  return (
    <section class="card">
      {title ? (
        <header class="card-head">
          <h3>
            {icon ? <Icon name={icon} /> : null}
            {title}
          </h3>
          {extra}
        </header>
      ) : null}
      {children}
    </section>
  )
}

export function Empty({ art, title, text, children }: { art: ComponentChildren; title: string; text: ComponentChildren; children?: ComponentChildren }) {
  return (
    <div class="empty">
      <div class="empty-art">{art}</div>
      <h2>{title}</h2>
      <p class="muted">{text}</p>
      {children ? <div class="row center">{children}</div> : null}
    </div>
  )
}

/** Shown while the first answer of the worker is on its way. */
export const Loading = () => (
  <div class="stack" aria-busy="true" aria-label="Loading">
    <div class="skeleton" style={{ height: '44px' }} />
    <div class="skeleton" style={{ height: '120px' }} />
    <div class="skeleton" style={{ height: '80px' }} />
  </div>
)

export function ErrorState({ title, text, onRetry }: { title: string; text: string; onRetry?: () => unknown }) {
  return (
    <Empty art={<Icon name="alert" size={30} />} title={title} text={text}>
      {onRetry ? (
        <Button icon="refresh" onClick={onRetry}>
          Try again
        </Button>
      ) : null}
    </Empty>
  )
}

export function Note({ tone, icon, children }: { tone: 'info' | 'warn' | 'danger' | 'ok'; icon?: string; children: ComponentChildren }) {
  const name = icon ?? (tone === 'danger' || tone === 'warn' ? 'alert' : tone === 'ok' ? 'check' : 'info')
  return (
    <div class={`note note-${tone}`} role={tone === 'danger' ? 'alert' : undefined}>
      <Icon name={name} />
      <div>{children}</div>
    </div>
  )
}

export function Switch({ label, checked, onChange, disabled }: { label: string; checked: boolean; onChange: (on: boolean) => void; disabled?: boolean }) {
  const s = useStore()
  const off = disabled || !!s.state.busy
  return (
    <label class={`switch${off ? ' is-disabled' : ''}`}>
      <input type="checkbox" role="switch" checked={checked} disabled={off} onChange={(e) => onChange(e.currentTarget.checked)} />
      <span class="track" aria-hidden="true">
        <span class="thumb" />
      </span>
      <span>{label}</span>
    </label>
  )
}

export function Segmented<T extends string>({
  label,
  options,
  value,
  onChange,
  disabled
}: {
  label: string
  options: { value: T; label: string }[]
  value: T
  onChange: (v: T) => void
  disabled?: boolean
}) {
  const s = useStore()
  return (
    <div class="segmented" role="radiogroup" aria-label={label}>
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={o.value === value ? 'true' : 'false'}
          class={o.value === value ? 'is-on' : ''}
          disabled={disabled || !!s.state.busy}
          onClick={() => o.value !== value && onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  )
}

/** Big radio cards, for choices that need a sentence each. */
export function Choices<T extends string>({
  label,
  options,
  value,
  onChange,
  busyPrefix
}: {
  label: string
  options: { value: T; title: string; text: string; icon?: string; badges?: Badge[] }[]
  value: T
  onChange: (v: T) => void
  busyPrefix?: string
}) {
  const s = useStore()
  return (
    <div class="choices" role="radiogroup" aria-label={label}>
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={o.value === value ? 'true' : 'false'}
          class={`choice${o.value === value ? ' is-on' : ''}`}
          disabled={!!s.state.busy}
          onClick={() => o.value !== value && onChange(o.value)}
        >
          {o.icon ? <span class="choice-icon">{busyPrefix && s.state.busy === `${busyPrefix}${o.value}` ? <Spinner /> : <Icon name={o.icon} size={18} />}</span> : null}
          <span class="choice-text">
            <strong>
              {o.title}
              {o.badges?.map((b) => <Tag key={b.text} {...b} />)}
            </strong>
            <span class="muted">{o.text}</span>
          </span>
          <span class="radio" aria-hidden="true" />
        </button>
      ))}
    </div>
  )
}

export function Field({ label, hint, error, saved, children }: {
  label: string; hint?: ComponentChildren; error?: string | null; saved?: SaveState; children: ComponentChildren
}) {
  return (
    <div class={`field${error ? ' has-error' : ''}`}>
      <div class="field-label">{label}{saved ? <SavedMark state={saved} /> : null}</div>
      {children}
      {error ? (
        <div class="field-error" role="alert">
          <Icon name="alert" size={13} />
          {error}
        </div>
      ) : hint ? (
        <div class="field-hint">{hint}</div>
      ) : null}
    </div>
  )
}

type InputProps = {
  value: string
  onInput: (v: string) => void
  label: string
  placeholder?: string
  type?: 'text' | 'password'
  onEnter?: () => void
  /** Takes over a paste (the text pasted); the field is then not changed by it. */
  onPaste?: (text: string) => void
  mono?: boolean
  disabled?: boolean
}

export function TextInput({ value, onInput, label, placeholder, type = 'text', onEnter, onPaste, mono, disabled }: InputProps) {
  return (
    <input
      class={`input${mono ? ' mono' : ''}`}
      // One of the two kinds the props allow; Preact's types split them.
      type={type as 'text'}
      value={value}
      placeholder={placeholder}
      aria-label={label}
      spellcheck={false}
      autocomplete="off"
      disabled={disabled}
      onInput={(e) => onInput(e.currentTarget.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && onEnter) {
          e.preventDefault()
          onEnter()
        }
      }}
      onPaste={(e: ClipboardEvent) => {
        const text = e.clipboardData?.getData('text') ?? ''
        if (onPaste && text) {
          e.preventDefault()
          onPaste(text)
        }
      }}
    />
  )
}

/**
 * A secret: typed or pasted hidden, shown on demand, and checked as it changes (`status` says
 * how the check went). `saved` says the relay already has one; `onCopy` and `onRotate` add
 * those actions where a secret can be copied or made anew.
 */
export function SecretField({
  label,
  value,
  onInput,
  onPaste,
  onEnter,
  placeholder,
  status,
  hint,
  saved,
  disabled,
  onCopy,
  onRotate
}: {
  label: string
  value: string
  onInput: (v: string) => void
  onPaste?: (text: string) => void
  onEnter?: () => void
  placeholder?: string
  status?: { kind: 'checking' | 'ok' | 'bad'; text: ComponentChildren } | null
  hint?: ComponentChildren
  saved?: boolean
  disabled?: boolean
  onCopy?: () => unknown
  onRotate?: () => unknown
}) {
  const [shown, setShown] = useState(false)
  return (
    <div class={`field${status?.kind === 'bad' ? ' has-error' : ''}`}>
      <div class="field-label">
        {label}
        {saved ? (
          <span class="saved">
            <Icon name="check" size={12} />
            Saved
          </span>
        ) : null}
      </div>
      <div class="secret">
        <Icon name="key" size={15} />
        <TextInput
          value={value}
          onInput={onInput}
          onPaste={onPaste}
          onEnter={onEnter}
          label={label}
          type={shown ? 'text' : 'password'}
          placeholder={placeholder ?? (saved ? 'Paste a new one to replace it' : 'Paste it here')}
          disabled={disabled}
          mono
        />
        {status?.kind === 'checking' ? <Spinner /> : null}
        {status?.kind === 'ok' ? <Icon name="check" class="ok-icon" /> : null}
        {value ? (
          <button type="button" class="icon-btn" aria-label={shown ? 'Hide' : 'Show'} title={shown ? 'Hide' : 'Show'} onClick={() => setShown(!shown)}>
            <Icon name={shown ? 'eye-off' : 'eye'} />
          </button>
        ) : null}
        {onCopy ? (
          <button type="button" class="icon-btn" aria-label="Copy" title="Copy" onClick={() => void onCopy()}>
            <Icon name="copy" />
          </button>
        ) : null}
        {onRotate ? (
          <button type="button" class="icon-btn" aria-label="Make a new one" title="Make a new one" onClick={() => void onRotate()}>
            <Icon name="refresh" />
          </button>
        ) : null}
      </div>
      {status?.kind === 'bad' ? (
        <div class="field-error" role="alert">
          <Icon name="alert" size={13} />
          {status.text}
        </div>
      ) : status ? (
        <div class={status.kind === 'ok' ? 'field-ok' : 'field-hint'}>
          {status.kind === 'ok' ? <Icon name="check" size={13} /> : null}
          {status.text}
        </div>
      ) : hint ? (
        <div class="field-hint">{hint}</div>
      ) : null}
    </div>
  )
}

/** Numbered setup steps; the first one not done is the current one. */
export function Steps({ steps }: { steps: { done: boolean; title: string }[] }) {
  const current = steps.findIndex((x) => !x.done)
  return (
    <ol class="steps">
      {steps.map((x, i) => (
        <li key={x.title} class={x.done ? 'is-done' : i === current ? 'is-now' : ''}>
          <span class="step-num">{x.done ? <Icon name="check" size={12} /> : String(i + 1)}</span>
          {x.title}
        </li>
      ))}
    </ol>
  )
}

/** A QR code from its path data (dark modules on a `size` grid), black on white whatever the theme. */
export function QrCode({ size, path, label }: { size: number; path: string; label: string }) {
  return (
    <div class="qr" role="img" aria-label={label}>
      <svg viewBox={`-2 -2 ${size + 4} ${size + 4}`} shape-rendering="crispEdges">
        <rect x={-2} y={-2} width={size + 4} height={size + 4} fill="#fff" />
        <path d={path} fill="#000" />
      </svg>
    </div>
  )
}

export function Facts({ items }: { items: ({ label: string; value: ComponentChildren; tone?: Tone } | null)[] }) {
  return (
    <dl class="facts">
      {items.filter(Boolean).map((x) => [
        <dt key={`${x!.label}-t`}>{x!.label}</dt>,
        <dd key={`${x!.label}-d`}>
          {x!.tone ? <Dot tone={x!.tone} /> : null}
          {x!.value}
        </dd>
      ])}
    </dl>
  )
}

export function ExternalLink({ href, children }: { href: string; children: ComponentChildren }) {
  const s = useStore()
  return (
    <a
      href={href}
      class="link"
      onClick={(e) => {
        e.preventDefault()
        s.open(href)
      }}
    >
      {children}
      <Icon name="external" size={12} />
    </a>
  )
}

/** A section that opens on demand (removing a channel, a relay on another machine). */
export function Disclosure({ icon, title, children }: { icon: string; title: string; children: ComponentChildren }) {
  return (
    <details class="more">
      <summary>
        <Icon name={icon} />
        {title}
      </summary>
      <div class="stack">{children}</div>
    </details>
  )
}

export type SelectOption<T extends string> = { value: T; label: string; detail?: string; disabled?: boolean }

let selects = 0

/**
 * A themed dropdown. Native <select> popups ignore the panel's colours in some Orca themes
 * (light rows with faint text in dark mode), so the list is drawn here: arrow keys, Home/End,
 * Enter or Space to pick, Escape or a click outside to close.
 */
export function Select<T extends string>({ label, value, options, onChange, disabled, placeholder }: {
  label: string
  value: T | ''
  options: SelectOption<T>[]
  onChange: (value: T) => void
  disabled?: boolean
  placeholder?: string
}) {
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(-1)
  const [id] = useState(() => `select-${++selects}`)
  const root = useRef<HTMLDivElement>(null)
  const list = useRef<HTMLUListElement>(null)
  const current = options.find((o) => o.value === value)
  const enabled = options.map((o, i) => (o.disabled ? -1 : i)).filter((i) => i >= 0)

  useEffect(() => {
    if (!open) return
    const outside = (e: Event) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', outside)
    return () => document.removeEventListener('pointerdown', outside)
  }, [open])

  useEffect(() => {
    if (open && active >= 0) list.current?.children[active]?.scrollIntoView?.({ block: 'nearest' })
  }, [open, active])

  const show = () => {
    if (disabled) return
    const at = options.findIndex((o) => o.value === value && !o.disabled)
    setActive(at >= 0 ? at : enabled[0] ?? -1)
    setOpen(true)
  }
  const pick = (i: number) => {
    const o = options[i]
    if (!o || o.disabled) return
    setOpen(false)
    if (o.value !== value) onChange(o.value)
  }
  const move = (step: number) => {
    if (!enabled.length) return
    const at = enabled.indexOf(active)
    setActive(enabled[at < 0 ? 0 : Math.min(enabled.length - 1, Math.max(0, at + step))])
  }
  const onKeyDown = (e: KeyboardEvent) => {
    if (disabled) return
    if (!open) {
      if (['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(e.key)) {
        e.preventDefault()
        show()
      }
      return
    }
    const keys: Record<string, () => void> = {
      ArrowDown: () => move(1),
      ArrowUp: () => move(-1),
      Home: () => setActive(enabled[0] ?? -1),
      End: () => setActive(enabled.at(-1) ?? -1),
      Enter: () => pick(active),
      ' ': () => pick(active),
      Escape: () => setOpen(false)
    }
    if (e.key === 'Tab') setOpen(false)
    const run = keys[e.key]
    if (run) {
      e.preventDefault()
      run()
    }
  }

  return (
    <div class={`select${open ? ' open' : ''}`} ref={root}>
      <button type="button" class="input select-button" aria-label={label} aria-haspopup="listbox" aria-expanded={open ? 'true' : 'false'}
        aria-controls={id} aria-activedescendant={open && active >= 0 ? `${id}-${active}` : undefined} disabled={disabled}
        onClick={() => (open ? setOpen(false) : show())} onKeyDown={onKeyDown}>
        <span class={`grow select-value${current ? '' : ' muted'}`}>{current?.label ?? placeholder ?? 'Select'}</span>
        {current?.detail ? <span class="select-detail">{current.detail}</span> : null}
        <Icon name="chevron" size={14} class="select-chevron" />
      </button>
      {open ? (
        <ul class="select-list" role="listbox" id={id} aria-label={label} ref={list}>
          {options.map((o, i) => (
            <li key={o.value} id={`${id}-${i}`} role="option" aria-selected={o.value === value ? 'true' : 'false'}
              aria-disabled={o.disabled ? 'true' : undefined} class={`select-option${i === active ? ' active' : ''}`}
              onPointerEnter={() => !o.disabled && setActive(i)} onPointerDown={(e) => e.preventDefault()} onClick={() => pick(i)}>
              <span class="select-check">{o.value === value ? <Icon name="check" size={14} /> : null}</span>
              <span class="grow">{o.label}</span>
              {o.detail ? <span class="select-detail">{o.detail}</span> : null}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}

/** A small mark next to a field that saves by itself: saving, then "Saved" for a moment. */
export function SavedMark({ state }: { state: SaveState }) {
  if (state === 'saving' || state === 'pending') {
    return <span class="saved-mark" aria-live="polite"><Spinner small /><span class="sr-only">Saving</span></span>
  }
  if (state === 'saved') {
    return <span class="saved-mark is-saved" aria-live="polite"><Icon name="check" size={12} />Saved</span>
  }
  return <span class="saved-mark" aria-live="polite" />
}

/**
 * Saves a value a moment after the last change (a quick run of picks saves once), and reports
 * the state for SavedMark. `save` resolves false when the change was refused.
 */
export function useAutosave<T>(save: (value: T) => Promise<boolean>, delay = 600) {
  const [state, setState] = useState<SaveState>('idle')
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const savedMark = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pending = useRef<(() => Promise<boolean>) | null>(null)
  const saving = useRef(false)
  const mounted = useRef(true)
  const flush = async () => {
    if (saving.current || timer.current || !pending.current) return
    const write = pending.current
    pending.current = null
    saving.current = true
    if (mounted.current) setState('saving')
    const ok = await write().catch(() => false)
    saving.current = false
    if (pending.current) {
      void flush()
    } else if (mounted.current) {
      setState(ok ? 'saved' : 'error')
      if (ok) savedMark.current = setTimeout(() => setState('idle'), 2500)
    }
  }
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      if (savedMark.current) clearTimeout(savedMark.current)
      if (timer.current) clearTimeout(timer.current)
      timer.current = null
      void flush()
    }
  }, [])
  const schedule = (value: T) => {
    if (savedMark.current) clearTimeout(savedMark.current)
    if (timer.current) clearTimeout(timer.current)
    pending.current = () => save(value)
    setState('pending')
    timer.current = setTimeout(() => {
      timer.current = null
      void flush()
    }, delay)
  }
  return { state, schedule }
}
