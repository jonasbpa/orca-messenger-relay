// For the tests: requests and answers between the panel and the worker, checked as Orca checks
// them. Orca passes JSON only: it refuses a request with an `undefined` field before the worker
// sees it, and an answer with one after the worker did its work. The test kit's `worker.request`
// drops such fields instead, so the tests go through the kit's host, which has Orca's own checks.
import { host } from 'orca'
import { mockHost, mount, mountWorker, type MountWorkerOptions, type TestWorker, type WorkerModule } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { keepApi } from './own-relay'

type Answer = (input: unknown) => unknown
type Call = { name: string; input?: unknown; timeoutMs?: number }

const answers = new Map<string, Answer>()
let calls = 0
let panel: Promise<unknown> | undefined

/** Whether Orca passes this value on: its rule for JSON, for tests that depend on the exact order
 *  of steps and so cannot wait for the host (`strict-host.test.ts` compares the two). */
export function isJson(value: unknown): boolean {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (Array.isArray(value)) return Array.from(value).every(isJson)
  return typeof value === 'object' && Object.values(value).every(isJson)
}

/** Refuses a request as Orca does, without waiting for the host. */
export function refuseNonJson(input: unknown): void {
  if (input !== undefined && !isJson(input)) throw Object.assign(new Error('input: Invalid input'), { code: 'invalid_params' })
}

/** One `plugin.request` as Orca runs it, answered by `answer`. */
export async function throughOrca(name: string, input: unknown, options: { timeoutMs?: number } | undefined, answer: Answer): Promise<unknown> {
  panel ??= mount({ default: () => null }, {
    host: mockHost({ results: { 'plugin.request': async (call: Call) => ({ output: (await answers.get(call.name)!(call.input)) ?? null }) } })
  })
  await panel
  // Its own name, so that requests under way at the same time find their own answer.
  const own = `${name}.n${++calls}`
  let failed: { err: unknown } | undefined
  answers.set(own, async (given) => {
    try {
      return await answer(given)
    } catch (err) {
      failed = { err }
      return null
    }
  })
  try {
    const { output } = await host.call('plugin.request', { name: own, input, ...options } as never) as { output: unknown }
    if (failed) throw failed.err
    return output
  } catch (err) {
    if (failed) throw failed.err
    // Orca also names the field, such as `input: Invalid input`.
    if ((err as { code?: string }).code === 'invalid_params') throw Object.assign(new Error(`input: ${(err as Error).message}`), { code: 'invalid_params' })
    throw Object.assign(new Error(`${name} answered with a non-JSON value`), { code: 'action_failed' })
  } finally {
    answers.delete(own)
  }
}

/** `mountWorker`, with every request and every answer checked as Orca does. */
export async function mountStrict(module: WorkerModule, options?: MountWorkerOptions): Promise<TestWorker> {
  let api: OrcaWorkerApi | undefined
  const worker = await mountWorker({
    ...module,
    default: (orca: OrcaWorkerApi) => module.default?.({
      ...(api = orca),
      panels: {
        ...orca.panels,
        handle: (name: string, handler: (input: unknown, context: unknown) => unknown) =>
          (orca.panels.handle as (name: string, handler: (input: unknown, context: unknown) => unknown) => unknown)(name,
            async (input, context) => {
              const answer = await handler(input, context)
              return throughOrca(name, null, undefined, () => answer)
            })
      }
    } as OrcaWorkerApi)
  }, options)
  const request = worker.request.bind(worker) as (name: string, input: unknown, caller?: unknown) => Promise<unknown>
  const strict = Object.assign(Object.create(worker) as TestWorker, {
    request: (name: string, input?: unknown, caller?: unknown) => throughOrca(name, input, undefined, (given) => request(name, given, caller))
  })
  keepApi(strict, api)
  return strict
}
