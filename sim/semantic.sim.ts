import { appendFileSync } from 'node:fs'
import { describe, test } from 'vitest'

import { Repo } from '../test/client.ts'
import { connect } from '../test/session.ts'

// Many agents change one repository whose functions call each other, against the real server.
// Run with `bun run sim` (every simulation), or only this one with
// `bun run build && BORROW_SIM=1 vitest run --project sim sim/semantic.sim.ts`. It measures what agents.sim.ts measures (speed, tasks done over, time waiting)
// and also how many changes went in that no longer fit together: calls written for a function's
// old parameters after another agent changed them.
//
// The repository has FILES files of FUNCS functions of LINES lines. A function's first line
// declares it with a version of its parameters (`export function s3_7(a, v1) {`), and each line
// of its body calls one of API functions (`  const x5 = s0_1(a, v1) // ...`). Two kinds of task:
//
// - body (most): rewrite two lines of a function, each now calling an API function with the
//   parameters the agent sees in the version it read (one line in six of a body calls one);
// - signature (SIG of them): change an API function's parameters (v1 to v2) and every call to it
//   in every file, as a refactoring does.
//
// A call is broken when it names parameters its function no longer has. Text merges never notice
// this: a body change made before a signature change went in still adds a call with the old
// parameters, on lines nobody else touched.
//
// Modes: crdt (nothing refused; clashing edits counted as lost), merge (lines borrowed in the
// integration, as `borrow push --no-symbols`), lock (lines held before editing), lock-read (and
// `&` on the files that declare what a change calls), names (checked by names, `symbols: true`),
// names-patch (the same, with a retry after `symbol-changed` costing PATCH of a task),
// names-watch (watching the names a change calls), names-reserve (refactorings reserve the name
// they change), names-rewrite (refactorings send the rewrite they make, `rewrites`) and
// names-infer (a plain push: the server works the rewrite out from the refactoring's diff).

const FILES = 10
const FUNCS = 10
const LINES = 20
const API = Number(process.env.SIM_API ?? 20)
const SIG = Number(process.env.SIM_SIG ?? 0.1)
const THINK_MS = Number(process.env.SIM_THINK_MS ?? 300)
const TASKS = Number(process.env.SIM_TASKS ?? 8)
const AGENTS = (process.env.SIM_AGENTS ?? '20').split(',').map(Number)
// How much of a task a retry costs when the refusal names what changed (`symbol-changed` names
// the function), for the `names-patch` mode: the agent reads that function and fixes its calls.
const PATCH = Number(process.env.SIM_PATCH ?? 0.25)

type Mode = 'crdt' | 'merge' | 'lock' | 'lock-read' | 'names' | 'names-patch' | 'names-watch' | 'names-reserve' | 'names-rewrite' | 'names-infer'
const MODES = (process.env.SIM_MODES ?? 'crdt,merge,lock,lock-read,names,names-patch,names-watch,names-reserve,names-rewrite,names-infer').split(',') as Mode[]

const say = (...parts: unknown[]) => appendFileSync(process.env.SIM_OUT ?? 'sim/results.txt', parts.join(' ') + '\n')
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function rng(seed: number) {
  let s = Math.imul(seed ^ 0x9e3779b9, 0x85ebca6b) >>> 0
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0
    return s / 2 ** 32
  }
}

const fileName = (f: number) => `src/f${f}.ts`
const fnName = (f: number, fn: number) => `s${f}_${fn}`
// The API functions are the first two of each file.
const apiName = (k: number) => fnName(k % FILES, Math.floor(k / FILES))
const apiFile = (k: number) => fileName(k % FILES)

function initial(seed: number): Record<string, string> {
  const r = rng(seed)
  const files: Record<string, string> = {}
  for (let f = 0; f < FILES; f++) {
    let text = ''
    for (let fn = 0; fn < FUNCS; fn++) {
      text += `export function ${fnName(f, fn)}(a, v1) {\n`
      // Every sixth line of a body calls an API function; the rest compute.
      for (let l = 1; l < LINES - 1; l++) text += l % 6 === 3 ? `  const x${l} = ${apiName(Math.floor(r() * API))}(a, v1) // ${f}:${fn}:${l}\n` : `  const x${l} = a + ${l} // ${f}:${fn}:${l}\n`
      text += '}\n'
    }
    files[fileName(f)] = text
  }
  return files
}

const declRe = /^export function (s\d+_\d+)\(a, v(\d+)\) \{$/
const callRe = /= (s\d+_\d+)\(a, v(\d+)\)/

// The parameters' version of every function, in a tree's files.
function versionsOf(files: Record<string, string>) {
  const out = new Map<string, number>()
  for (const text of Object.values(files)) {
    for (const line of text.split('\n')) {
      const m = declRe.exec(line)
      if (m) out.set(m[1], Number(m[2]))
    }
  }
  return out
}

// Calls that name parameters their function no longer has.
function broken(files: Record<string, string>) {
  const versions = versionsOf(files)
  let n = 0
  for (const text of Object.values(files)) {
    for (const line of text.split('\n')) {
      const m = callRe.exec(line)
      if (m && versions.get(m[1]) !== Number(m[2])) n++
    }
  }
  return n
}

async function agent(repo: Repo, name: string, counter: { sent: number }) {
  const res = await connect(repo.path, { 'borrow-name': name, 'borrow-role': 'agent' }, repo.target)
  if (!res.socket) throw new Error(`connect failed: ${res.status}`)
  const ws = res.socket
  const replies = new Map<string, (m: any) => void>()
  const events: any[] = []
  const waiters: (() => void)[] = []
  ws.onMessage((d) => {
    const m = JSON.parse(d)
    if (m.type === 'reply') replies.get(m.req)?.(m)
    else {
      events.push(m)
      for (const w of waiters.splice(0)) w()
    }
  })
  return {
    send(type: string, fields: Record<string, unknown> = {}): Promise<{ status: number; body: any }> {
      const req = crypto.randomUUID()
      counter.sent++
      return new Promise((ok) => {
        replies.set(req, (m) => {
          replies.delete(req)
          ok({ status: m.status, body: m.body })
        })
        ws.send(JSON.stringify({ req, ...fields, type }))
      })
    },
    // Waits up to `ms` for a notice that matches, without taking it; .None when none came.
    async within(match: (e: any) => boolean, ms: number) {
      const end = performance.now() + ms
      for (;;) {
        const e = events.find(match)
        if (e) return e
        const left = end - performance.now()
        if (left <= 0) return undefined
        await new Promise<void>((r) => {
          const timer = setTimeout(r, left)
          waiters.push(() => {
            clearTimeout(timer)
            r()
          })
        })
      }
    },
    async take(match: (e: any) => boolean) {
      for (;;) {
        const i = events.findIndex(match)
        if (i >= 0) return events.splice(i, 1)[0]
        await new Promise<void>((r) => waiters.push(r))
      }
    },
    close: () => ws.close(),
  }
}

type Agent = Awaited<ReturnType<typeof agent>>

const reasons = new Map<string, number>()
const count = (r: { body: any }) => {
  const k = String(r.body?.reason ?? r.body?.outcome?.reason ?? JSON.stringify(r.body).slice(0, 60))
  reasons.set(k, (reasons.get(k) ?? 0) + 1)
}

const texts = new Map<string, string>()
async function readAll(repo: Repo, a: Agent) {
  const v = (await a.send('pointer', { pointer: 'main' })).body.version as number
  const tree = (await a.send('version', { version: v })).body.files as Record<string, string>
  const files: Record<string, string> = {}
  await Promise.all(
    Object.entries(tree).map(async ([path, hash]) => {
      let text = texts.get(hash)
      if (text === undefined) texts.set(hash, (text = await repo.text(hash)))
      files[path] = text
    }),
  )
  return { v, files }
}

interface Task {
  kind: 'body' | 'sig'
  f: number
  fn: number
  callees: number[]
  at: number[]
  api: number
}

interface Edit {
  changes: Record<string, string>
  // Line regions (1-based) the edit changes, in the numbers of the version it was made on.
  regions: string[]
  // For a refactoring, the rewrite that describes it (sent in `names-rewrite`).
  rewrites?: { from: string; to: string }[]
}

function edit(files: Record<string, string>, t: Task, who: string): Edit {
  if (t.kind === 'body') {
    const path = fileName(t.f)
    const lines = files[path].split('\n')
    const versions = versionsOf(files)
    const at = lines.findIndex((l) => l.startsWith(`export function ${fnName(t.f, t.fn)}(`))
    const regions: string[] = []
    t.at.forEach((k, i) => {
      const callee = apiName(t.callees[i])
      lines[at + k] = `  const x${k} = ${callee}(a, v${versions.get(callee)}) // ${t.f}:${t.fn}:${k} by ${who} ${crypto.randomUUID().slice(0, 8)}`
      regions.push(`${path}#L${at + k + 1}-${at + k + 1}`)
    })
    return { changes: { [path]: lines.join('\n') }, regions }
  }
  const name = apiName(t.api)
  const old = versionsOf(files).get(name)!
  const changes: Record<string, string> = {}
  const regions: string[] = []
  for (const [path, text] of Object.entries(files)) {
    const lines = text.split('\n')
    let changed = false
    for (let i = 0; i < lines.length; i++) {
      const before = lines[i]
      if (before === `export function ${name}(a, v${old}) {`) lines[i] = `export function ${name}(a, v${old + 1}) {`
      else lines[i] = before.replace(`= ${name}(a, v${old})`, `= ${name}(a, v${old + 1})`)
      if (lines[i] !== before) {
        changed = true
        regions.push(`${path}#L${i + 1}-${i + 1}`)
      }
    }
    if (changed) changes[path] = lines.join('\n')
  }
  return { changes, regions, rewrites: [{ from: `${name}(a, v${old})`, to: `${name}(a, v${old + 1})` }] }
}

// The regions a task holds before editing, in the lock modes: a body task its function's lines;
// a signature task the lines it will change (the declaration and every call).
function toHold(files: Record<string, string>, t: Task): string[] {
  if (t.kind === 'sig') return edit(files, t, 'plan').regions
  const path = fileName(t.f)
  const at = files[path].split('\n').findIndex((l) => l.startsWith(`export function ${fnName(t.f, t.fn)}(`)) + 1
  return [`${path}#L${at}-${at + LINES - 1}`]
}

async function hold(a: Agent, task: string, regions: string[], base: number) {
  const r = await a.send('borrow', { task, targets: regions.map((region) => ({ pointer: 'main', region, base })), kind: 'mut', wait: true })
  if (r.status === 200) return true
  if (r.status !== 202) {
    count(r)
    return false
  }
  const e = await a.take((x) => (x.event === 'granted' || x.event === 'refused') && x.task === task)
  if (e.event === 'refused') count({ body: { reason: `waited, then ${e.reason ?? e.why}` } })
  return e.event === 'granted'
}

interface Result {
  wall: number
  redone: number
  waitMs: number
  broken: number
  lost: number
  sent: number
  refusedBy: Record<string, number>
  // Tasks done over, by kind, and the most tries one task needed.
  sigRedone: number
  maxTries: number
}

async function run(mode: Mode, agents: number, hot: boolean, seed: number): Promise<Result> {
  const repo = await Repo.create(initial(seed))
  const counter = { sent: 0 }
  const conns = await Promise.all(Array.from({ length: agents }, (_, i) => agent(repo, `sim-${i}`, counter)))
  let redone = 0
  let waitMs = 0
  let lost = 0
  let sigRedone = 0
  let maxTries = 0
  const refusedBy: Record<string, number> = {}
  const started = performance.now()
  await Promise.all(
    conns.map(async (a, i) => {
      const r = rng(seed * 1000 + i)
      const task = `t${i}`
      await a.send('open', { task })
      for (let n = 0; n < TASKS; n++) {
        const t: Task = {
          kind: r() < SIG ? 'sig' : 'body',
          f: hot && r() < 0.5 ? Math.floor(r() * 2) : Math.floor(r() * FILES),
          fn: Math.floor(r() * FUNCS),
          callees: [Math.floor(r() * API), Math.floor(r() * API)],
          at: [1 + Math.floor(r() * 9), 10 + Math.floor(r() * 8)],
          api: Math.floor(r() * API),
        }
        let think = THINK_MS
        let tries = 0
        for (;;) {
          tries++
          maxTries = Math.max(maxTries, tries)
          if (tries > 1 && t.kind === 'sig') sigRedone++
          let { v, files } = await readAll(repo, a)
          const locking = mode === 'lock' || mode === 'lock-read'
          if (locking) {
            const before = performance.now()
            if (mode === 'lock-read' && t.kind === 'body') {
              // What the change will depend on: the files that declare the functions it calls.
              const deps = [...new Set(t.callees.map(apiFile))]
              await a.send('borrow', { task, targets: deps.map((region) => ({ pointer: 'main', region, base: v })), kind: 'shared' })
            }
            const got = await hold(a, task, toHold(files, t), v)
            waitMs += performance.now() - before
            if (!got) {
              await a.send('release', { task })
              redone++
              continue
            }
            ;({ v, files } = await readAll(repo, a))
          }
          if (mode === 'names-watch' || mode === 'names-reserve') {
            // Watch the names the change will use; if one is written meanwhile, stop and start
            // over at once rather than finish a change that will be refused.
            const names = t.kind === 'body' ? t.callees.map(apiName) : [apiName(t.api)]
            // A refactoring reserves the name it changes, so the calls made meanwhile go after it.
            const write = mode === 'names-reserve' && t.kind === 'sig'
            let w = await a.send('watch', { task, pointer: 'main', base: v, names, ...(write ? { write: true } : {}) })
            const reservedBy = w.status === 409 ? [w.body.detail.name] : (w.body.reserved ?? [])
            if (reservedBy.length > 0) {
              // Someone is changing a function this change uses: wait until it lands, then read.
              if (w.status === 409) w = await a.send('watch', { task, pointer: 'main', base: v, names })
              const before = performance.now()
              await a.within((e) => e.event === 'symbol-changed' && e.task === task && e.version > v && e.symbols.some((x: string) => reservedBy.includes(x)), 10_000)
              waitMs += performance.now() - before
              continue
            }
            const early = w.body.changed?.length > 0 ? w.body.changed[0] : await a.within((e) => e.event === 'symbol-changed' && e.task === task && e.version > v, think)
            if (early) {
              refusedBy['watched'] = (refusedBy['watched'] ?? 0) + 1
              redone++
              continue
            }
          } else {
            await sleep(think)
          }
          think = THINK_MS
          const e = edit(files, t, `sim-${i}`)
          const changes: Record<string, string> = {}
          for (const [p, text] of Object.entries(e.changes)) changes[p] = await repo.put(text)
          // names-infer sends no rewrites and lets the server work them out; the other names modes
          // turn that off, to measure each idea on its own.
          const extra = locking
            ? {}
            : { borrow: true, ...(mode.startsWith('names') ? { symbols: true } : {}), ...(mode === 'names-rewrite' && e.rewrites ? { rewrites: e.rewrites } : {}), ...(mode.startsWith('names') && mode !== 'names-infer' ? { infer: false } : {}) }
          const out = await a.send('integrate', { task, op: crypto.randomUUID(), pointer: 'main', base: v, changes, ...extra })
          if (locking) await a.send('release', { task })
          if (out.status === 200 && out.body.status === 'integrated') break
          count(out)
          const why = String(out.body?.reason ?? out.status)
          refusedBy[why] = (refusedBy[why] ?? 0) + 1
          // A CRDT never refuses: the two edits of the same lines are interleaved, which leaves
          // those lines broken. It is counted, and the task is not done over.
          if (mode === 'crdt') {
            lost++
            break
          }
          if (mode === 'names-patch' && why === 'symbol-changed') think = THINK_MS * PATCH
          if (why === 'symbol-reserved') {
            // The change calls a function another task is changing: wait for that to land.
            const names: string[] = out.body.detail.symbols
            const before = performance.now()
            await a.within((e) => e.event === 'symbol-changed' && e.task === task && e.version > v && e.symbols.some((x: string) => names.includes(x)), 10_000)
            waitMs += performance.now() - before
          }
          redone++
        }
      }
    }),
  )
  const wall = performance.now() - started
  const end = await readAll(repo, conns[0])
  for (const a of conns) a.close()
  return { wall, redone, waitMs, broken: broken(end.files), lost, sent: counter.sent, refusedBy, sigRedone, maxTries }
}

describe('agents changing code that calls itself', () => {
  for (const hot of [false, true]) {
    test(`${hot ? 'hot' : 'spread'} workload`, { timeout: 3_600_000 }, async () => {
      const rows: string[] = []
      for (const mode of MODES) {
        for (const n of AGENTS) {
          const seeds = Number(process.env.SIM_SEEDS ?? 1)
          const sum: Result = { wall: 0, redone: 0, waitMs: 0, broken: 0, lost: 0, sent: 0, refusedBy: {}, sigRedone: 0, maxTries: 0 }
          for (let s = 1; s <= seeds; s++) {
            const one = await run(mode, n, hot, s)
            sum.wall += one.wall / seeds
            sum.redone += one.redone / seeds
            sum.waitMs += one.waitMs / seeds
            sum.broken += one.broken / seeds
            sum.lost += one.lost / seeds
            sum.sent += one.sent / seeds
            sum.sigRedone += one.sigRedone / seeds
            sum.maxTries = Math.max(sum.maxTries, one.maxTries)
            for (const [k, c] of Object.entries(one.refusedBy)) sum.refusedBy[k] = (sum.refusedBy[k] ?? 0) + c / seeds
          }
          const work = n * TASKS * THINK_MS
          const refused = Object.entries(sum.refusedBy).map(([k, c]) => `${k}:${c.toFixed(1)}`).join(' ')
          rows.push(
            [
              mode.padEnd(12),
              String(n).padStart(3),
              (sum.wall / 1000).toFixed(1).padStart(6) + ' s',
              (work / sum.wall).toFixed(1).padStart(5) + 'x',
              sum.redone.toFixed(1).padStart(6),
              ((sum.waitMs / (n * TASKS)) | 0).toString().padStart(6) + ' ms',
              (sum.sent / (n * TASKS)).toFixed(1).padStart(5),
              sum.broken.toFixed(1).padStart(6),
              sum.lost.toFixed(1).padStart(5),
              sum.sigRedone.toFixed(1).padStart(5),
              String(sum.maxTries).padStart(4),
              '  ' + refused,
            ].join('  '),
          )
        }
      }
      reasons.clear()
      say(
        `\nsemantic, ${hot ? 'hot (half the tasks in 2 of 10 files)' : 'spread (any of 10 files)'}: ${TASKS} tasks per agent, ${THINK_MS} ms each, ${SIG * 100}% change an API function's parameters, ${process.env.SIM_SEEDS ?? 1} seeds\n` +
          `mode          agents   wall  speed  redone  wait/task  msgs  broken  lost  sigre  max  refused\n${rows.join('\n')}`,
      )
    })
  }
})
