import { execFileSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inject, test } from 'vitest'

import { Repo } from '../test/client.ts'
import { cliPath } from '../test/net/server.ts'

// The command's peak memory for a clone and a push of a repository of many files.
const say = (...p: unknown[]) => appendFileSync(process.env.SIM_OUT ?? 'sim/results.txt', p.join(' ') + '\n')

function peak(cwd: string, args: string[]) {
  const t0 = performance.now()
  const out = execFileSync('python3', ['-c', 'import resource,subprocess,sys; r=subprocess.run(sys.argv[1:]); print(r.returncode, resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss)', cliPath(), ...args], { cwd, env: { ...process.env, BORROW_NAME: 'agent-1' }, encoding: 'utf8' })
  const [code, kb] = out.trim().split('\n').pop()!.split(' ')
  return { code: Number(code), mib: Number(kb) / 1024, s: (performance.now() - t0) / 1000 }
}

test('peak memory of clone and push', { timeout: 600_000 }, async () => {
  for (const n of [Number(process.env.SIM_FILES ?? 2000)]) {
    const files: Record<string, string> = {}
    for (let i = 0; i < n; i++) files[`src/d${i % 50}/f${i}.ts`] = `export const x${i} = ${i}\n`.repeat(100)
    const repo = await Repo.create(files)
    const d = await mkdtemp(join(tmpdir(), 'mem-'))
    const c = peak(d, ['clone', `${inject('borrowUrl')}${repo.path}`, 'wc'])
    const wc = join(d, 'wc')
    for (let i = 0; i < n; i += 10) await writeFile(join(wc, `src/d${i % 50}/f${i}.ts`), `export const y${i} = ${i}\n`.repeat(101))
    const p = peak(wc, ['push', '-m', 'many'])
    if (process.env.SIM_BIG) {
      const big = new Uint8Array(Number(process.env.SIM_BIG))
      for (let i = 0; i < big.length; i++) big[i] = (i * 2654435761) >>> 24
      await writeFile(join(wc, 'big.bin'), big)
      const bp = peak(wc, ['push', '-m', 'big'])
      const bc = peak(d, ['clone', `${inject('borrowUrl')}${repo.path}`, 'wc2'])
      say(`a ${big.length} B file: push ${bp.code} ${bp.mib.toFixed(0)} MiB ${bp.s.toFixed(1)} s, clone with it ${bc.code} ${bc.mib.toFixed(0)} MiB ${bc.s.toFixed(1)} s`)
    }
    say(`files ${n}${process.env.SIM_BIG ? ` + ${process.env.SIM_BIG} B file` : ''}: clone ${c.code} ${c.mib.toFixed(0)} MiB, push of ${n / 10} changed ${p.code} ${p.mib.toFixed(0)} MiB`)
  }
})
