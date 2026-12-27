import { describe, expect, test } from 'vitest'

import { target } from '#target'
import { Repo } from '../test/client.ts'

// Random messages and requests, with wrong types, huge numbers and odd paths: the server may
// refuse them, but never answers 5xx or stops answering.

const kinds = ['approve', 'borrow', 'cancel', 'check', 'condition', 'freeze', 'gc', 'heartbeat', 'init', 'integrate', 'log', 'move', 'open', 'outcome', 'pending', 'pointer', 'pointers', 'release', 'tag', 'task', 'tree', 'unfreeze', 'untag', 'verify', 'version', 'withdraw', 'nonsense', '']
const fields = ['task', 'op', 'pointer', 'base', 'changes', 'regions', 'region', 'version', 'tree', 'name', 'passed', 'check', 'paths', 'until', 'tag', 'from', 'to', 'hash', 'files', 'graceMs', 'confirm', 'message', 'wait', 'since', 'limit', 'reason', 'id', 'pending', 'parts']

function random(seed: number) {
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648
  const pick = <T>(a: T[]) => a[Math.floor(rnd() * a.length)]!
  return { rnd, pick }
}

describe('fuzzing', () => {
  test('1,500 random messages never break the server', async () => {
    const { rnd, pick } = random(5)
    const value = (d = 0): unknown => {
      const r = rnd()
      if (r < 0.12) return pick(['', 'main', 'a.txt', 'a.txt#L1-2', '../x', '/abs', 'a'.repeat(5000), '\u0000', '😀', 't1', 'op-1', '0'.repeat(64)])
      if (r < 0.24) return pick([0, -1, 1, 2, 1.5, 1e308, -1e308, 2 ** 53, 2 ** 63, NaN])
      if (r < 0.3) return pick([true, false, null])
      if (r < 0.4 && d < 3) return Array.from({ length: Math.floor(rnd() * 4) }, () => value(d + 1))
      if (r < 0.5 && d < 3) return Object.fromEntries(Array.from({ length: Math.floor(rnd() * 4) }, () => [pick([...fields, 'a.txt', 'main', 'x/y']), value(d + 1)]))
      return pick<unknown>(['main', 'a.txt', 't1', 1, { 'a.txt': null }, [{ pointer: 'main', region: 'a.txt' }]])
    }
    const repo = await Repo.create({ 'a.txt': 'a\nb\nc\n', 'd/e.txt': 'e\n' })
    await repo.task('a1', 't1')
    const broken: string[] = []
    for (let i = 0; i < 1500; i++) {
      const kind = pick(kinds)
      const body = Object.fromEntries(Array.from({ length: Math.floor(rnd() * 5) }, () => [pick(fields), value()]))
      const who = pick(['a1', 'a2', 'ci', 'admin'] as const)
      try {
        const r = await repo.send(who, kind, body)
        if (r.status >= 500) broken.push(`${kind} ${JSON.stringify(body).slice(0, 300)} -> ${r.status} ${JSON.stringify(r.body).slice(0, 200)}`)
      } catch (err) {
        broken.push(`${kind} ${JSON.stringify(body).slice(0, 200)} threw ${String(err).slice(0, 100)}`)
      }
    }
    expect((await repo.send('admin', 'pointer', { pointer: 'main' })).status).toBe(200)
    expect(broken.slice(0, 10)).toEqual([])
  }, 600_000)

  test('1,500 random HTTP requests never break the server', async () => {
    const { rnd, pick } = random(9)
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    const zero = '0'.repeat(64)
    const real = await repo.put('a\n')
    const paths = ['/', '/healthz', '/repos', '/repos/', `/repos/${repo.name}`, `${repo.path}/objects`, `${repo.path}/objects/`, `${repo.path}/objects/${zero}`, `${repo.path}/objects/${real}`, `${repo.path}/objects/zz`, `${repo.path}/objects/${zero}/x`, '/repos/%00/objects/x', '/repos/../x', `/repos/${'n'.repeat(300)}/objects/${zero}`, `${repo.path}/other`, `${repo.path}/objects/have`, `${repo.path}/objects/get`, `${repo.path}/objects/put`]
    const bodies = [undefined, '', 'x', '\u0000borrow-chunks 2\n', `\u0000borrow-chunks 2\n${real} 2\n`, `\u0000borrow-chunks 1\n${real} 2\n`, `\u0000borrow-chunks 2\n${real} 99999999999999999999\n`, `\u0000borrow-chunks 2\n${real} -1\n`, '\u0000borrow-chunks 2\nzz\n', `${real}\n${zero}\n`, `${real} 2\na\n`, `${real} 99\na\n`, `${zero} 1\nx`, `${real} 2\na\n${real} -1\n`]
    const broken: string[] = []
    for (let i = 0; i < 1500; i++) {
      const method = pick(['GET', 'PUT', 'HEAD', 'POST', 'DELETE', 'OPTIONS', 'PATCH'])
      const path = pick(paths)
      const body = method === 'GET' || method === 'HEAD' ? undefined : pick(bodies)
      try {
        const r = await target.request(path, { method, body, signal: AbortSignal.timeout(10_000) })
        if (r.status >= 500) broken.push(`${method} ${path} ${JSON.stringify(body)?.slice(0, 80)} -> ${r.status} ${(await r.text()).slice(0, 120)}`)
        else await r.arrayBuffer()
      } catch (err) {
        broken.push(`${method} ${path} ${JSON.stringify(body)?.slice(0, 80)} threw ${String(err).slice(0, 80)}`)
      }
    }
    expect(broken.slice(0, 10)).toEqual([])
  }, 600_000)
})
