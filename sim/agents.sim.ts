import { appendFileSync } from 'node:fs'
import { describe, test } from 'vitest'

import { Repo } from '../test/client.ts'
import { connect } from '../test/session.ts'

// Many agents change one repository at once, each borrowing in one of four ways, against the
// real server. Run with `bun run sim` (it is not part of `bun run check`); it prints a table.
//
// The repository has FILES files of FUNCS functions, each LINES lines long. A task picks a
// function, takes THINK_MS to work out its change (the time an agent would spend editing), and
// rewrites two lines of it. When a change cannot go in, the agent reads again and does the task
// over, so its THINK_MS is spent again.

const FILES = 10
const FUNCS = 10
const LINES = 20
const THINK_MS = Number(process.env.SIM_THINK_MS ?? 300)
const TASKS = Number(process.env.SIM_TASKS ?? 8)
const AGENTS = (process.env.SIM_AGENTS ?? '1,5,10,20').split(',').map(Number)

type Mode = 'line-at-push' | 'line-in-integrate' | 'line-ahead' | 'file-ahead' | 'repo-ahead'
const MODES = (process.env.SIM_MODES ?? 'line-at-push,line-in-integrate,line-ahead,file-ahead,repo-ahead').split(',') as Mode[]

// Vitest keeps a test's console to itself, so what the simulation reports goes to a file too.
const say = (...parts: unknown[]) => appendFileSync(process.env.SIM_OUT ?? 'sim/results.txt', parts.join(' ') + '\n')

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

// A small random number generator, so a run can be repeated.
function rng(seed: number) {
  let s = Math.imul(seed ^ 0x9e3779b9, 0x85ebca6b) >>> 0
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0
    return s / 2 ** 32
  }
}

const fileName = (f: number) => `src/f${f}.ts`
const startLine = (fn: number) => fn * LINES + 1

function initial(): Record<string, string> {
  const files: Record<string, string> = {}
  for (let f = 0; f < FILES; f++) {
    let text = ''
    for (let fn = 0; fn < FUNCS; fn++) for (let l = 0; l < LINES; l++) text += `f${f} fn${fn} line${l}\n`
    files[fileName(f)] = text
  }
  return files
}

// One agent's connection, with replies matched to requests and notices kept until taken.
async function agent(repo: Repo, name: string) {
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
      if (process.env.SIM_DEBUG) say(name, '->', type, JSON.stringify(fields).slice(0, 120))
      return new Promise((ok) => {
        replies.set(req, (m) => {
          replies.delete(req)
          if (process.env.SIM_DEBUG) say(name, '<-', type, m.status)
          ok({ status: m.status, body: m.body })
        })
        ws.send(JSON.stringify({ req, ...fields, type }))
      })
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
async function read(repo: Repo, a: Agent, path: string) {
  const v = (await a.send('pointer', { pointer: 'main' })).body.version as number
  const hash = (await a.send('version', { version: v })).body.files[path] as string
  let text = texts.get(hash)
  if (text === undefined) texts.set(hash, (text = await repo.text(hash)))
  return { v, text }
}

// Rewrites lines 5 and 12 of the function: the lines are found by their first words, which
// stay put however the file has changed around them.
function change(text: string, f: number, fn: number, who: string) {
  const lines = text.split('\n')
  const at = lines.findIndex((l) => l.startsWith(`f${f} fn${fn} line0`))
  for (const k of [5, 12]) lines[at + k] = `f${f} fn${fn} line${k} by ${who} ${crypto.randomUUID().slice(0, 8)}`
  // The changed lines, 1-based, as the command borrows them (one region per changed line).
  return { text: lines.join('\n'), regions: [at + 6, at + 13].map((n) => `#L${n}-${n}`) }
}

interface Result {
  wall: number
  redone: number
  waitMs: number
}

// Borrows `region` and answers what it was granted on (`at`: the pointer's version then and the
// file's hash there), or undefined when it was refused.
async function hold(a: Agent, task: string, region: string, base: number): Promise<{ version: number; files: Record<string, string> } | undefined> {
  const r = await a.send('borrow', { task, targets: [{ pointer: 'main', region, base }], kind: 'mut', wait: true })
  if (r.status === 200) return r.body.at.main
  if (r.status !== 202) {
    count(r)
    if (process.env.SIM_DEBUG) say('borrow', task, region, 'base', base, r.status, JSON.stringify(r.body))
    return undefined
  }
  const e = await a.take((x) => (x.event === 'granted' || x.event === 'refused') && x.task === task)
  if (e.event === 'refused') count({ body: { reason: `waited, then ${e.reason ?? e.why}` } })
  return e.event === 'granted' ? e.at.main : undefined
}

async function textOf(repo: Repo, hash: string) {
  let text = texts.get(hash)
  if (text === undefined) texts.set(hash, (text = await repo.text(hash)))
  return text
}

async function run(mode: Mode, agents: number, hot: boolean, seed: number): Promise<Result> {
  const repo = await Repo.create(initial())
  const conns = await Promise.all(Array.from({ length: agents }, (_, i) => agent(repo, `sim-${i}`)))
  let redone = 0
  let waitMs = 0
  const started = performance.now()
  await Promise.all(
    conns.map(async (a, i) => {
      const r = rng(seed * 1000 + i)
      const task = `t${i}`
      await a.send('open', { task })
      for (let n = 0; n < TASKS; n++) {
        // A hot workload sends half the tasks to the first two files, as when agents work on
        // the same feature.
        const f = hot && r() < 0.5 ? Math.floor(r() * 2) : Math.floor(r() * FILES)
        const fn = Math.floor(r() * FUNCS)
        const path = fileName(f)
        for (;;) {
          let { v, text } = await read(repo, a, path)
          if (mode !== 'line-at-push' && mode !== 'line-in-integrate') {
            const region = mode === 'file-ahead' ? path : mode === 'repo-ahead' ? 'src' : `${path}#L${startLine(fn)}-${startLine(fn) + LINES - 1}`
            const before = performance.now()
            // The region is named in the numbers of the version read; lines move as others
            // integrate, so a function is found again by its first line.
            const lines = text.split('\n')
            const at = lines.findIndex((l) => l.startsWith(`f${f} fn${fn} line0`)) + 1
            const named = mode === 'line-ahead' ? `${path}#L${at}-${at + LINES - 1}` : region
            const got = await hold(a, task, named, v)
            waitMs += performance.now() - before
            if (!got) {
              redone++
              continue
            }
            // The grant says which version it was granted on, so the file is not asked for again.
            v = got.version
            text = await textOf(repo, got.files[path]!)
          }
          await sleep(THINK_MS)
          const c = change(text, f, fn, `sim-${i}`)
          if (mode === 'line-at-push') {
            const b = await a.send('borrow', { task, targets: c.regions.map((r) => ({ pointer: 'main', region: path + r, base: v })), kind: 'mut' })
            if (b.status !== 200) {
              count(b)
              if (process.env.SIM_DEBUG) say('borrow', b.status, JSON.stringify(b.body))
              redone++
              continue
            }
          }
          const hash = await repo.put(c.text)
          // line-in-integrate borrows the changed lines in the integration itself (`borrow: true`),
          // which gives them back when it is refused, so it sends no release.
          const inIntegrate = mode === 'line-in-integrate'
          const out = await a.send('integrate', { task, op: crypto.randomUUID(), pointer: 'main', base: v, changes: { [path]: hash }, ...(inIntegrate ? { borrow: true } : {}) })
          if (!inIntegrate) await a.send('release', { task })
          if (out.status === 200) break
          count(out)
          if (process.env.SIM_DEBUG) say('integrate', out.status, JSON.stringify(out.body))
          redone++
        }
      }
    }),
  )
  const wall = performance.now() - started
  for (const a of conns) a.close()
  return { wall, redone, waitMs }
}

describe('agents changing one repository at once', () => {
  for (const hot of [false, true]) {
    test(`${hot ? 'hot' : 'spread'} workload`, { timeout: 3_600_000 }, async () => {
      const rows: string[] = []
      for (const mode of MODES) {
        for (const n of AGENTS) {
          // Several seeds, averaged, since one run varies by a few tenths of a second.
          const seeds = Number(process.env.SIM_SEEDS ?? 1)
          const r: Result = { wall: 0, redone: 0, waitMs: 0 }
          for (let s = 1; s <= seeds; s++) {
            const one = await run(mode, n, hot, s)
            r.wall += one.wall / seeds
            r.redone += one.redone / seeds
            r.waitMs += one.waitMs / seeds
          }
          const work = n * TASKS * THINK_MS
          rows.push(
            [mode.padEnd(17), String(n).padStart(3), (r.wall / 1000).toFixed(1).padStart(6) + ' s', (work / r.wall).toFixed(1).padStart(5) + 'x', String(Math.round(r.redone)).padStart(4), ((r.waitMs / (n * TASKS)) | 0).toString().padStart(6) + ' ms'].join('  '),
          )
        }
      }
      say(`reasons: ${JSON.stringify(Object.fromEntries(reasons))}`)
      reasons.clear()
      say(`\n${hot ? 'hot (half the tasks in 2 of 10 files)' : 'spread (any of 10 files)'}: ${TASKS} tasks per agent, ${THINK_MS} ms each\nmode           agents   wall  speed  redone  wait/task\n${rows.join('\n')}`)
    })
  }
})
