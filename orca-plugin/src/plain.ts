/**
 * A request or an answer as Orca passes it on: it takes JSON only and refuses the whole message for
 * one field that is `undefined`, so such fields are left out, which is what they mean here.
 */
export function plain<T>(value: T): T {
  if (Array.isArray(value)) return value.map(plain) as T
  if (typeof value !== 'object' || value === null) return value
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined).map(([k, v]) => [k, plain(v)])) as T
}
