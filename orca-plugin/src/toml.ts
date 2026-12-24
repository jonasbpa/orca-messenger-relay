// Reads a relay.toml in any form TOML allows, so that what the relay reads is what the panel
// reads. Text values only: a number, date or true/false is kept as it is written. What it cannot
// read is an error, never a guess.

export type TomlTable = { [key: string]: TomlValue }
/** Anything but text, as it is written. */
class Plain {
  constructor(readonly written: string) {}
}
export type TomlValue = string | Plain | TomlValue[] | TomlTable

const ESCAPES: Record<string, string> = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', e: '\x1b', '"': '"', '\\': '\\' }
export const isTable = (v: TomlValue | undefined): v is TomlTable => typeof v === 'object' && !Array.isArray(v) && !(v instanceof Plain)
/** Whether this is that whole number, however it is written. */
export const isNumber = (v: TomlValue | undefined, n: number) => v instanceof Plain && Number(v.written.replaceAll('_', '')) === n
/** Whether this is `false`. */
export const isFalse = (v: TomlValue | undefined) => v instanceof Plain && v.written === 'false'
const table = (): TomlTable => Object.create(null) as TomlTable

export function parseToml(source: string): TomlTable {
  const text = source.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  let at = 0
  // Never the text itself in an error: it can hold secrets.
  const fail = (): never => {
    throw new Error(`line ${text.slice(0, at).split('\n').length} of the file is not valid TOML`)
  }
  const match = (re: RegExp): string | null => {
    re.lastIndex = at
    const found = re.exec(text)
    if (!found) return null
    at += found[0].length
    return found[0]
  }
  const expect = (s: string) => (text.startsWith(s, at) ? void (at += s.length) : fail())
  const space = () => match(/[ \t]*/y)
  const blank = () => match(/(?:[ \t\n]|#[^\n]*)*/y)
  const endOfLine = () => {
    match(/[ \t]*(?:#[^\n]*)?/y)
    if (at < text.length) expect('\n')
  }

  const quoted = (multiline: boolean): string => {
    const quote = text[at]
    const close = multiline && text.startsWith(quote.repeat(3), at) ? quote.repeat(3) : quote
    const long = close.length === 3
    at += close.length
    if (long && text[at] === '\n') at++
    let out = ''
    for (;;) {
      if (at >= text.length || (!long && text[at] === '\n')) return fail()
      if (text.startsWith(close, at)) {
        at += close.length
        // Up to two more quotes belong to the text: """a""""
        while (long && text[at] === quote) {
          out += quote
          at++
        }
        return out
      }
      if (quote === '"' && text[at] === '\\') {
        at++
        if (long && match(/[ \t]*\n[ \t\n]*/y) !== null) continue
        const code = match(/x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}/y)
        if (code) {
          const point = parseInt(code.slice(1), 16)
          if (point > 0x10ffff) return fail()
          out += String.fromCodePoint(point)
        } else {
          out += ESCAPES[text[at]] ?? fail()
          at++
        }
        continue
      }
      out += text[at++]
    }
  }

  const key = (): string[] => {
    const parts: string[] = []
    do {
      space()
      parts.push(text[at] === '"' || text[at] === "'" ? quoted(false) : match(/[A-Za-z0-9_-]+/y) ?? fail())
      space()
    } while (match(/\./y))
    return parts
  }

  /** The table a dotted path leads to, made on the way; in a list of tables, its last one. */
  const enter = (from: TomlTable, path: string[]): TomlTable => path.reduce((t, name) => {
    const next = (t[name] ??= table())
    const last = Array.isArray(next) ? next.at(-1) : next
    return isTable(last) ? last : fail()
  }, from)

  const assign = (into: TomlTable) => {
    const path = key()
    expect('=')
    space()
    const name = path.pop()!
    const target = enter(into, path)
    if (name in target) fail()
    target[name] = value()
  }

  const value = (): TomlValue => {
    const c = text[at]
    if (c === '"' || c === "'") return quoted(true)
    if (c === '[') {
      at++
      const list: TomlValue[] = []
      for (blank(); !match(/\]/y); blank()) {
        list.push(value())
        blank()
        if (text[at] !== ']') expect(',')
      }
      return list
    }
    if (c === '{') {
      at++
      const inline = table()
      for (blank(); !match(/\}/y); blank()) {
        assign(inline)
        blank()
        if (text[at] !== '}') expect(',')
      }
      return inline
    }
    // A date may have a space before its time.
    return new Plain(match(/\d{4}-\d\d-\d\d \d\d:[\d:.+Z-]+|[A-Za-z0-9_+.:-]+/y) ?? fail())
  }

  const root = table()
  let current = root
  for (blank(); at < text.length; blank()) {
    if (match(/\[\[/y)) {
      const path = key()
      expect(']]')
      const name = path.pop()!
      const parent = enter(root, path)
      const list = (parent[name] ??= [])
      if (!Array.isArray(list)) return fail()
      list.push((current = table()))
    } else if (match(/\[/y)) {
      const path = key()
      expect(']')
      current = enter(root, path)
    } else {
      assign(current)
    }
    endOfLine()
  }
  return root
}
