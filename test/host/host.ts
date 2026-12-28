// The tests' host for the server (dist/borrow.wasm, built from blood/server). It is not shipped:
// it is one way to give the module what the README's "実行環境に求めるもの" lists, on workerd. It
// holds no rules: it gives the module the clock, a Durable Object's SQLite, an R2 bucket and the
// request's body, and does what the module asks for.
//
// R2 is asynchronous and WebAssembly calls are not, so each call into the module is an attempt:
// when the module asks for something the bridge has not fetched yet (an object, a listing, the
// request's body), the attempt ends, the bridge rolls back what it wrote, fetches everything that
// was asked for, and runs the attempt again. In a repository an attempt runs synchronously inside
// one SQLite transaction, so a message happens whole or not at all. What the module wants done
// afterwards (send, close, set the alarm, delete objects, answer) comes back as effects, done once
// the attempt has committed.
import wasm from '../../dist/borrow.wasm'

export interface Env {
  REPO: DurableObjectNamespace
  OBJECTS: R2Bucket
  // The settings, as the tests' config gives them; one that is not set may be null.
  LEASE_MS?: string | null
  MAX_BORROW_MS?: string | null
  GC_GRACE_MS?: string | null
  MAX_OBJECT_BYTES?: string | null
  GC_INTERVAL_MS?: string | null
  ALLOW_DESTROY?: string | null
  CONTENDED_IDLE_MS?: string | null
}

const VARS = ['LEASE_MS', 'MAX_BORROW_MS', 'GC_GRACE_MS', 'MAX_OBJECT_BYTES', 'GC_INTERVAL_MS', 'ALLOW_DESTROY', 'CONTENDED_IDLE_MS'] as const

export interface Exports {
  memory: WebAssembly.Memory
  __wasm_call_ctors?: () => void
  blood_alloc(size: number, align: number): number
  blood_free(ptr: number, size: number): void
  bw_init(): number
  bw_admit(cp: number, cn: number, np: number, nn: number): number
  bw_message(ep: number, en: number, cp: number, cn: number, mp: number, mn: number, text: number): number
  bw_alarm(ep: number, en: number): number
  bw_fetch(ep: number, en: number, rp: number, rn: number): number
  bw_settings(ep: number, en: number): number
}

export interface Effect {
  what: { t: string; [key: string]: unknown }
  body: Uint8Array
}

// What one attempt can reach, and what it asked for.
interface Attempt {
  sql?: SqlStorage
  answered: Map<string, Uint8Array | null>
  stored: Set<string>
  asked: Map<string, { op: string; key?: string; prefix?: string; keys?: string[] }>
  puts: Map<string, { encoding: string; data: Uint8Array }>
  effects: Effect[]
  last: Uint8Array
}

const DONE = 0
const NEED = 1
const BROKEN = 2

const encoder = new TextEncoder()
const decoder = new TextDecoder()

export const utf8 = (s: string) => encoder.encode(s)

export const envBytes = (env: Env) => utf8(JSON.stringify(Object.fromEntries(VARS.map((k) => [k, env[k] ?? null]))))

let instance: Exports | undefined
let current: Attempt | undefined

function attempt(): Attempt {
  if (!current) throw new Error('the server called the host outside an attempt')
  return current
}

// Objects read or stored lately, by key, as `get` and `head` answer them, up to CACHE_BYTES.
// An object's key is its content's hash, so what is kept never goes out of date; it is dropped
// when the object is deleted.
const CACHE_BYTES = 16 * 1024 * 1024
const objectCache = new Map<string, { get: Uint8Array; head: Uint8Array }>()
let cacheBytes = 0

function cached(key: string) {
  const o = objectCache.get(key)
  if (o) {
    // Most recently used last.
    objectCache.delete(key)
    objectCache.set(key, o)
  }
  return o
}

function remember(key: string, get: Uint8Array, size: number, uploaded: number) {
  if (get.length > CACHE_BYTES / 8) return
  forget(key)
  objectCache.set(key, { get, head: utf8(JSON.stringify({ size, uploaded })) })
  cacheBytes += get.length
  for (const [k, o] of objectCache) {
    if (cacheBytes <= CACHE_BYTES) break
    objectCache.delete(k)
    cacheBytes -= o.get.length
  }
}

function forget(key: string) {
  const o = objectCache.get(key)
  if (!o) return
  objectCache.delete(key)
  cacheBytes -= o.get.length
}

const view = (ptr: number, len: number) => new Uint8Array(instance!.memory.buffer, ptr >>> 0, len >>> 0)
const text = (ptr: number, len: number) => decoder.decode(view(ptr, len))

function answer(a: Attempt, data: Uint8Array): number {
  a.last = data
  return data.length
}

const imports = {
  env: {
    bh_now: () => Date.now(),
    bh_sql(qp: number, qn: number, ap: number, an: number): number {
      const a = attempt()
      if (!a.sql) throw new Error('the server asked for SQL outside a repository')
      try {
        const rows = a.sql.exec(text(qp, qn), ...(JSON.parse(text(ap, an)) as unknown[])).toArray()
        return answer(a, utf8(JSON.stringify(rows)))
      } catch (e) {
        return -1 - answer(a, utf8(String((e as Error).message ?? e)))
      }
    },
    bh_take(ptr: number, len: number) {
      view(ptr, len).set(attempt().last.subarray(0, len >>> 0))
    },
    bh_io(rp: number, rn: number): number {
      const a = attempt()
      const req = text(rp, rn)
      if (a.answered.has(req)) {
        const got = a.answered.get(req)
        return got ? answer(a, got) : -2
      }
      const q = JSON.parse(req) as { op: string; key?: string; prefix?: string; keys?: string[] }
      // Objects are named by their content, so one read before is still right: answered at once,
      // without ending the attempt.
      const known = q.key === undefined ? undefined : cached(q.key)
      if (known && q.op === 'get') return answer(a, known.get)
      if (known && q.op === 'head') return answer(a, known.head)
      a.asked.set(req, q)
      return -1
    },
    bh_put(kp: number, kn: number, ep: number, en: number, dp: number, dn: number): number {
      const a = attempt()
      const key = text(kp, kn)
      if (a.stored.has(key)) return 1
      a.puts.set(key, { encoding: text(ep, en), data: view(dp, dn).slice() })
      return 0
    },
    bh_effect(wp: number, wn: number, bp: number, bn: number) {
      attempt().effects.push({ what: JSON.parse(text(wp, wn)) as Effect['what'], body: view(bp, bn).slice() })
    },
  },
}

function module(): Exports {
  if (instance) return instance
  if (!(wasm instanceof WebAssembly.Module)) throw new Error('borrow.wasm must be imported as a compiled module')
  instance = new WebAssembly.Instance(wasm, imports).exports as unknown as Exports
  instance.__wasm_call_ctors?.()
  return instance
}

type Run = (e: Exports, args: { ptr: number; len: number }[]) => number

// Calls into the module with `args` copied into its memory.
function call(a: Attempt, args: Uint8Array[], run: Run): number {
  const e = module()
  const placed = args.map((b) => {
    const ptr = e.blood_alloc(Math.max(b.length, 1), 16) >>> 0
    if (ptr === 0) throw new Error('the server ran out of memory')
    new Uint8Array(e.memory.buffer, ptr, b.length).set(b)
    return { ptr, len: b.length }
  })
  current = a
  try {
    return run(e, placed)
  } catch (err) {
    // A trap leaves the module in an unknown state; the next call starts a fresh one.
    instance = undefined
    throw err
  } finally {
    current = undefined
    if (instance === e) {
      for (const p of placed) e.blood_free(p.ptr, Math.max(p.len, 1))
      // Memory never shrinks; after a large object, start again small.
      if (e.memory.buffer.byteLength > 64 * 1024 * 1024) instance = undefined
    }
  }
}

const fresh = (sql: SqlStorage | undefined, answered: Map<string, Uint8Array | null>, stored: Set<string>): Attempt => ({
  sql,
  answered,
  stored,
  asked: new Map(),
  puts: new Map(),
  effects: [],
  last: new Uint8Array(),
})

export interface Io {
  bucket?: R2Bucket
  sql?: SqlStorage
  transaction?: (fn: () => void) => void
  body?: () => Promise<Uint8Array>
}

async function fulfil(io: Io, a: Attempt) {
  const bucket = io.bucket
  if (!bucket && (a.asked.size > 0 || a.puts.size > 0)) throw new Error('the server asked for the bucket where there is none')
  // Objects go in before anything is read, so that an attempt that stores an object and then
  // reads it (a spliced file whose lines another borrow follows) finds it.
  await Promise.all(
    [...a.puts].map(async ([key, p]) => {
      await bucket!.put(key, p.data, p.encoding ? { customMetadata: { encoding: p.encoding } } : undefined)
      a.stored.add(key)
      const got = new Uint8Array(p.data.length + 1)
      got[0] = p.encoding === 'gzip' ? 1 : 0
      got.set(p.data, 1)
      remember(key, got, p.data.length, Date.now())
      a.answered.set(JSON.stringify({ op: 'head', key }), utf8(JSON.stringify({ size: p.data.length, uploaded: Date.now() })))
    }),
  )
  await Promise.all(
    [...a.asked].map(async ([req, q]) => {
      let got: Uint8Array | null = null
      if (q.op === 'head') {
        const o = await bucket!.head(q.key!)
        got = o && utf8(JSON.stringify({ size: o.size, uploaded: o.uploaded.getTime() }))
      } else if (q.op === 'get') {
        const o = await bucket!.get(q.key!)
        if (o) {
          const data = new Uint8Array(await o.arrayBuffer())
          got = new Uint8Array(data.length + 1)
          got[0] = o.customMetadata?.encoding === 'gzip' ? 1 : 0
          got.set(data, 1)
          remember(q.key!, got, o.size, o.uploaded.getTime())
        }
      } else if (q.op === 'list') {
        const all: { key: string; size: number; uploaded: number; encoding: string }[] = []
        let cursor: string | undefined
        do {
          const page = await bucket!.list({ prefix: q.prefix!, cursor, include: ['customMetadata'] })
          for (const o of page.objects) all.push({ key: o.key, size: o.size, uploaded: o.uploaded.getTime(), encoding: o.customMetadata?.encoding ?? '' })
          cursor = page.truncated ? page.cursor : undefined
        } while (cursor)
        got = utf8(JSON.stringify(all))
      } else if (q.op === 'digest') {
        got = await digest(bucket!, q.keys ?? [])
      } else if (q.op === 'body') {
        if (!io.body) throw new Error('the server asked for a body outside a request')
        got = await io.body()
      } else throw new Error(`the server asked for an unknown operation: ${q.op}`)
      a.answered.set(req, got)
    }),
  )
}

// The SHA-256 of the objects `keys` joined in order, and each one's size, read as a stream so
// that a large file is never held whole: `{ sha256, sizes }`, or `{ unreadable: key }` for one kept
// in a form only the module can read (a delta), or null when one is missing.
async function digest(bucket: R2Bucket, keys: string[]): Promise<Uint8Array | null> {
  const hash = new crypto.DigestStream('SHA-256')
  const writer = hash.getWriter()
  const sizes: number[] = []
  for (const key of keys) {
    const o = await bucket.get(key)
    if (!o) {
      await writer.abort()
      return null
    }
    const encoding = o.customMetadata?.encoding ?? ''
    if (encoding !== '' && encoding !== 'gzip') {
      await o.body.cancel()
      await writer.abort()
      return utf8(JSON.stringify({ unreadable: key }))
    }
    const body = encoding === 'gzip' ? o.body.pipeThrough(new DecompressionStream('gzip')) : o.body
    let size = 0
    for await (const part of body as unknown as AsyncIterable<Uint8Array>) {
      size += part.length
      await writer.write(part)
    }
    sizes.push(size)
  }
  await writer.close()
  const sha256 = [...new Uint8Array(await hash.digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
  return utf8(JSON.stringify({ sha256, sizes }))
}

// Runs one call into the module until it is done, fetching what it asks for in between, and
// answers the effects of the attempt that committed.
export async function drive(io: Io, args: Uint8Array[], run: Run): Promise<Effect[]> {
  const answered = new Map<string, Uint8Array | null>()
  const stored = new Set<string>()
  for (let tries = 0; ; tries++) {
    if (tries > 100_000) throw new Error('the server kept asking for more')
    const a = fresh(io.sql, answered, stored)
    let code = DONE
    const body = () => {
      code = call(a, args, run)
      if (code === BROKEN) throw new Error(String(a.effects.find((x) => x.what.t === 'fail')?.what.message ?? 'the server failed'))
      // In a repository, objects go into the bucket before anything that refers to them commits.
      if (code === NEED || (io.transaction && a.puts.size > 0)) throw ROLLBACK
    }
    try {
      if (io.transaction) io.transaction(body)
      else body()
    } catch (e) {
      if (e !== ROLLBACK) throw e
    }
    if (code === NEED || (io.transaction && a.puts.size > 0)) {
      if (a.asked.size === 0 && a.puts.size === 0) throw new Error('the server asked for nothing')
      await fulfil(io, a)
      continue
    }
    if (a.puts.size > 0) await fulfil(io, { ...a, asked: new Map() })
    return a.effects
  }
}

const ROLLBACK = Symbol('rollback')

// One call that needs nothing asynchronous (creating the tables).
export function once(sql: SqlStorage, run: Run) {
  const a = fresh(sql, new Map(), new Set())
  if (call(a, [], run) !== DONE) throw new Error(String(a.effects.find((x) => x.what.t === 'fail')?.what.message ?? 'the server failed'))
}

// The settings that `vars` give, or why they are not valid (used by the tests).
export function settingsOf(vars: Record<string, string | null | undefined>): { settings?: Record<string, number>; invalid?: string } {
  const a = fresh(undefined, new Map(), new Set())
  call(a, [utf8(JSON.stringify(vars))], (e, [env]) => e.bw_settings(env!.ptr, env!.len))
  const w = a.effects[0]!.what
  return w.t === 'settings' ? { settings: w.settings as Record<string, number> } : { invalid: String(w.message) }
}

export async function deleteObjects(bucket: R2Bucket, keys: string[]) {
  for (const k of keys) forget(k)
  for (let i = 0; i < keys.length; i += 1000) await bucket.delete(keys.slice(i, i + 1000))
}

export const respond = (e: Effect) => new Response(e.body, { status: Number(e.what.status), headers: e.what.headers as Record<string, string> })
