import { appendFileSync } from 'node:fs'
import { writeFile, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, inject, test } from 'vitest'

import { Repo } from '../test/client.ts'
import { cli, tempDir } from '../test/net/server.ts'

// Agents running the real command at once: each changes its own line of one shared file and
// pushes, ROUNDS times; a refused push pulls and pushes again. Run with `bun run sim`.
const AGENTS = (process.env.SIM_AGENTS ?? '1,10').split(',').map(Number)
const ROUNDS = Number(process.env.SIM_ROUNDS ?? 10)
const say = (...parts: unknown[]) => appendFileSync(process.env.SIM_OUT ?? 'sim/results.txt', parts.join(' ') + '\n')

async function run(n: number) {
  const text = Array.from({ length: n * 10 }, (_, i) => `line ${i}`).join('\n') + '\n'
  const repo = await Repo.create({ 'shared.txt': text })
  const url = `${inject('borrowUrl')}${repo.path}`
  const dirs: string[] = []
  for (let i = 0; i < n; i++) {
    const d = await tempDir()
    const r = await cli(d.path, ['clone', url, 'wc'], { BORROW_NAME: `agent-${i}` })
    if (r.code !== 0) throw new Error(r.output)
    dirs.push(join(d.path, 'wc'))
  }
  let pushes = 0
  let refused = 0
  let pushMs = 0
  const started = performance.now()
  await Promise.all(
    dirs.map(async (wc, i) => {
      const env = { BORROW_NAME: `agent-${i}` }
      for (let k = 0; k < ROUNDS; k++) {
        for (;;) {
          const file = join(wc, 'shared.txt')
          const lines = (await readFile(file, 'utf8')).split('\n')
          const at = lines.findIndex((l) => l.startsWith(`line ${i * 10} `) || l === `line ${i * 10}`)
          lines[at] = `line ${i * 10} round ${k}`
          await writeFile(file, lines.join('\n'))
          const t0 = performance.now()
          const r = await cli(wc, ['push', '-m', `round ${k}`], env)
          pushMs += performance.now() - t0
          pushes++
          if (r.code === 0) break
          refused++
          await cli(wc, ['pull'], env)
        }
      }
    }),
  )
  return { wall: performance.now() - started, pushes, refused, pushMs }
}

describe('agents pushing with the command at once', () => {
  test('each agent changes its own line of one file', { timeout: 3_600_000 }, async () => {
    const rows: string[] = []
    for (const n of AGENTS) {
      const r = await run(n)
      rows.push(`${String(n).padStart(3)}  ${(r.wall / 1000).toFixed(2).padStart(6)} s  ${(r.pushMs / r.pushes).toFixed(0).padStart(5)} ms/push  ${String(r.refused).padStart(4)} refused of ${r.pushes}`)
    }
    say(`\npush: ${ROUNDS} rounds per agent\nagents   wall   per push   refused\n${rows.join('\n')}`)
  })
})
