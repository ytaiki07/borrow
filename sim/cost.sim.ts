import { execFileSync } from 'node:child_process'
import { appendFileSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { inject, test } from 'vitest'

import { Repo } from '../test/client.ts'
import { connect } from '../test/session.ts'

// What integrations cost the server: CPU time and memory of the server process, the time one
// integration takes, and how its database grows. Run with `bun run sim`; set SIM_LABEL to tell
// runs of different builds apart in the output.

const say = (...p: unknown[]) => appendFileSync(process.env.SIM_OUT ?? 'sim/results.txt', p.join(' ') + '\n')
const LABEL = process.env.SIM_LABEL ?? ''
const SMALL_N = Number(process.env.SIM_N ?? 200)

function serverPid(): number {
  const out = execFileSync('pgrep', ['-f', `borrow-do-storage=${inject('borrowData')}`], { encoding: 'utf8' }).trim().split('\n')
  return Number(out[0])
}

const TICK_MS = 1000 / Number(execFileSync('getconf', ['CLK_TCK'], { encoding: 'utf8' }).trim())

function cpuMs(pid: number) {
  const f = readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].split(' ')
  return (Number(f[11]) + Number(f[12])) * TICK_MS
}

function mem(pid: number) {
  const s = readFileSync(`/proc/${pid}/status`, 'utf8')
  const kb = (k: string) => Number(new RegExp(`${k}:\\s+(\\d+)`).exec(s)?.[1] ?? 0)
  return { rss: kb('VmRSS') / 1024, peak: kb('VmHWM') / 1024 }
}

function dirBytes(path: string): number {
  let n = 0
  for (const e of readdirSync(path, { withFileTypes: true })) {
    const p = join(path, e.name)
    n += e.isDirectory() ? dirBytes(p) : statSync(p).size
  }
  return n
}

async function conn(repo: Repo, name: string) {
  const res = await connect(repo.path, { 'borrow-name': name, 'borrow-role': 'agent' }, repo.target)
  if (!res.socket) throw new Error(`connect failed: ${res.status}`)
  const ws = res.socket
  const replies = new Map<string, (m: any) => void>()
  ws.onMessage((d) => {
    const m = JSON.parse(d)
    if (m.type === 'reply') replies.get(m.req)?.(m)
  })
  return {
    send(type: string, fields: Record<string, unknown> = {}): Promise<{ status: number; body: any }> {
      const req = crypto.randomUUID()
      return new Promise((ok, ng) => {
        const timer = setTimeout(() => ng(new Error(`no reply to ${type} in 60 s`)), 60_000)
        replies.set(req, (m) => {
          clearTimeout(timer)
          replies.delete(req)
          ok({ status: m.status, body: m.body })
        })
        ws.send(JSON.stringify({ req, ...fields, type }))
      })
    },
    close: () => ws.close(),
  }
}

// A TypeScript-like file of `n` functions of 10 lines, each calling another.
function code(n: number, salt = '') {
  let t = ''
  for (let i = 0; i < n; i++) {
    t += `export function f${i}(a, b) {\n`
    for (let l = 0; l < 8; l++) t += `  const v${l} = f${(i * 7 + l) % n}(a, b) + ${l} // ${salt}\n`
    t += '}\n'
  }
  return t
}

// The first line of a function body at or after `at`.
function bodyLine(lines: string[], at: number) {
  while (!lines[at].startsWith('  const')) at++
  return at
}

function rewrite(text: string, every: number, tag: string) {
  return text
    .split('\n')
    .map((l, i) => (i % every === Math.min(3, every - 1) && l.startsWith('  const') ? `${l} ${tag}` : l))
    .join('\n')
}

interface Row {
  name: string
  n: number
  ms: number
  cpu: number
}

async function measure(name: string, n: number, pid: number, body: () => Promise<void>): Promise<Row> {
  const c0 = cpuMs(pid)
  const t0 = performance.now()
  await body()
  return { name, n, ms: (performance.now() - t0) / n, cpu: (cpuMs(pid) - c0) / n }
}

test('what integrations cost the server', { timeout: 3_600_000 }, async () => {
  const step = (s: string) => { const m = mem(serverPid()); say(`cost ${LABEL}: ${s} at ${new Date().toISOString()}, server ${m.rss.toFixed(0)} MiB (peak ${m.peak.toFixed(0)})`) }
  const pid = serverPid()
  const rows: Row[] = []
  const symbols = { borrow: true, symbols: true }

  step('One agent, small ')
  // One agent, small changes: 2 lines of a 2,000-line file, one after another.
  {
    const repo = await Repo.create({ 'src/a.ts': code(200), 'src/b.ts': code(200) })
    const a = await conn(repo, 'one')
    await a.send('open', { task: 't' })
    let v = await repo.version()
    let text = code(200)
    rows.push(
      await measure('1 agent, 2 lines of a 2,000-line file', SMALL_N, pid, async () => {
        for (let k = 0; k < SMALL_N; k++) {
          const lines = text.split('\n')
          for (const at of [(k * 37) % 1990 + 1, (k * 91) % 1990 + 1]) lines[bodyLine(lines, at)] += ` k${k}`
          text = lines.join('\n')
          const r = await a.send('integrate', { task: 't', op: crypto.randomUUID(), pointer: 'main', base: v, changes: { 'src/a.ts': await repo.put(text) }, ...symbols })
          if (r.body.status !== 'integrated') throw new Error(JSON.stringify(r.body))
          v = r.body.versions.main
        }
      }),
    )
    a.close()
  }

  step('A large diff')
  if (!process.env.SIM_SMALL) {
  // Large diffs: a tenth of the lines of a file of about 790 KiB, and half of one of 200 KiB.
  // (Half of the 790 KiB file is not measured: no build answered it within 60 s.)
  for (const [fns, every] of [[2700, 10], [700, 2]] as const) {
    const t0 = code(fns)
    const repo = await Repo.create({ 'src/big.ts': t0 })
    const a = await conn(repo, 'one')
    await a.send('open', { task: 't' })
    let v = await repo.version()
    let text = t0
    rows.push(
      await measure(`1 agent, 1/${every} of the lines of a ${(t0.length / 1024) | 0} KiB file`, 5, pid, async () => {
        for (let k = 0; k < 5; k++) {
          text = rewrite(text, every, `r${k}`)
          const r = await a.send('integrate', { task: 't', op: crypto.randomUUID(), pointer: 'main', base: v, changes: { 'src/big.ts': await repo.put(text) }, ...symbols })
          if (r.body.status !== 'integrated') throw new Error(JSON.stringify(r.body).slice(0, 300))
          v = r.body.versions.main
          if (process.env.SIM_PAUSE) await new Promise((ok) => setTimeout(ok, Number(process.env.SIM_PAUSE)))
        }
      }),
    )
    a.close()
  }
  {
    const big = code(2700)
    const repo = await Repo.create({ 'src/big.ts': big })
    const a = await conn(repo, 'one')
    await a.send('open', { task: 't' })
    let v = await repo.version()
    let text = big
    // One line of the same file.
    rows.push(
      await measure(`1 agent, 1 line of a ${(big.length / 1024) | 0} KiB file`, 20, pid, async () => {
        for (let k = 0; k < 20; k++) {
          const lines = text.split('\n')
          lines[bodyLine(lines, 5 + k * 11)] += ` one${k}`
          text = lines.join('\n')
          const r = await a.send('integrate', { task: 't', op: crypto.randomUUID(), pointer: 'main', base: v, changes: { 'src/big.ts': await repo.put(text) }, ...symbols })
          if (r.body.status !== 'integrated') throw new Error(JSON.stringify(r.body).slice(0, 300))
          v = r.body.versions.main
        }
      }),
    )
    a.close()
  }

  }
  step('An agent integrat')
  // An agent integrating from a base 500 versions old (the check reads every footprint since).
  {
    const repo = await Repo.create({ 'src/a.ts': code(200), 'src/b.ts': code(200) })
    const a = await conn(repo, 'one')
    await a.send('open', { task: 't' })
    const first = await repo.version()
    let v = first
    let text = code(200)
    for (let k = 0; k < 500; k++) {
      const lines = text.split('\n')
      lines[bodyLine(lines, (k * 37) % 1990 + 1)] += ` k${k}`
      text = lines.join('\n')
      v = (await a.send('integrate', { task: 't', op: crypto.randomUUID(), pointer: 'main', base: v, changes: { 'src/a.ts': await repo.put(text) }, ...symbols })).body.versions.main
    }
    const b = code(200).replace('  const v0 = f0(a, b) + 0', '  const v0 = f0(a, b) + 100')
    rows.push(
      await measure('1 agent, from a base 500 versions old', 20, pid, async () => {
        for (let k = 0; k < 20; k++) {
          const r = await a.send('integrate', { task: 't', op: crypto.randomUUID(), pointer: 'main', base: first, changes: { 'src/b.ts': await repo.put(b + `// ${k}\n`) }, ...symbols })
          if (r.status !== 200 && r.body.reason !== 'stale-base') throw new Error(JSON.stringify(r.body).slice(0, 300))
        }
      }),
    )
    a.close()
  }

  step('20 agents at once')
  // 20 agents at once, each changing its own function's lines in one of 10 files, no thinking.
  {
    const files: Record<string, string> = {}
    for (let f = 0; f < 10; f++) files[`src/f${f}.ts`] = code(200, `f${f}`)
    const repo = await Repo.create(files)
    const agents = await Promise.all(Array.from({ length: 20 }, (_, i) => conn(repo, `a${i}`)))
    const texts = new Map<string, string>()
    let done = 0
    const lat: number[] = []
    const row = await measure('20 agents at once, 2 lines each', 400, pid, async () => {
      await Promise.all(
        agents.map(async (a, i) => {
          await a.send('open', { task: `t${i}` })
          for (let k = 0; k < 20; k++) {
            for (;;) {
              const ver = (await a.send('pointer', { pointer: 'main' })).body.version as number
              const tree = (await a.send('version', { version: ver })).body.files as Record<string, string>
              const path = `src/f${(i + k) % 10}.ts`
              let t = texts.get(tree[path])
              if (t === undefined) texts.set(tree[path], (t = await repo.text(tree[path])))
              const lines = t.split('\n')
              const at = lines.findIndex((l) => l.startsWith(`export function f${i * 10 + (k % 10)}(`))
              lines[at + 2] += ` a${i}k${k}`
              lines[at + 6] += ` a${i}k${k}`
              const t0 = performance.now()
              const r = await a.send('integrate', { task: `t${i}`, op: crypto.randomUUID(), pointer: 'main', base: ver, changes: { [path]: await repo.put(lines.join('\n')) }, ...symbols })
              lat.push(performance.now() - t0)
              if (r.body.status === 'integrated') break
            }
            done++
          }
        }),
      )
    })
    lat.sort((x, y) => x - y)
    rows.push({ ...row, name: `${row.name} (integrate p50 ${lat[lat.length >> 1].toFixed(1)} ms, p95 ${lat[Math.floor(lat.length * 0.95)].toFixed(1)} ms)` })
    for (const a of agents) a.close()
  }

  const m = mem(pid)
  const disk = dirBytes(inject('borrowData'))
  say(
    `\ncost ${LABEL}: per integration, wall time and the server process's CPU time\n` +
      rows.map((r) => `${r.name.padEnd(80)} ${r.ms.toFixed(1).padStart(7)} ms  ${r.cpu.toFixed(1).padStart(7)} ms CPU`).join('\n') +
      `\nserver memory: ${m.rss.toFixed(0)} MiB now, ${m.peak.toFixed(0)} MiB at most; data on disk ${(disk / 1024 / 1024).toFixed(1)} MiB`,
  )
})
