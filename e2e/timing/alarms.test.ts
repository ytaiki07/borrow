import { env } from 'cloudflare:workers'
import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test'
import { describe, expect, test } from 'vitest'

import { Repo } from '../../test/client.ts'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

const stub = (repo: Repo) => env.REPO.get(env.REPO.idFromName(repo.path.split('/')[2]!))

const stored = <T>(repo: Repo, query: string) =>
  runInDurableObject(stub(repo), (_, state) => state.storage.sql.exec(query).toArray() as T[])

async function afterAlarm(repo: Repo, ms: number) {
  await sleep(ms)
  await runDurableObjectAlarm(stub(repo))
}

describe('alarms', () => {
  test('a freeze with an end time lifts itself and lets the waiting integration land', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    const until = Temporal.Now.instant().add({ milliseconds: 300 }).toString()
    await repo.send('admin', 'freeze', { pointer: 'main', until })
    expect((await repo.integrate('a1', 't1', 1, { 'a.txt': 'b\n' })).body.reason).toBe('frozen')
    await afterAlarm(repo, 350)
    expect(await stored(repo, `SELECT name, version FROM pointers`)).toEqual([{ name: 'main', version: 2 }])
    expect(await stored(repo, `SELECT * FROM freezes`)).toEqual([])
  })

  test('a watch ends once WATCH_MS has passed without the task sending it again, and its reservation with it', async () => {
    const repo = await Repo.create({ 'a.txt': 'export function f(a) {}\n', 'b.txt': 'x\n' })
    const w = await repo.send('a1', 'watch', { task: 't1', pointer: 'main', base: 1, names: ['f'], write: true })
    expect(w.body.until).toBeGreaterThan(Date.now())
    const reserved = await repo.integrate('a2', 't2', 1, { 'b.txt': 'f(1)\n' }, 'main', crypto.randomUUID(), { symbols: true })
    expect(reserved.body.reason).toBe('symbol-reserved')
    // Sent again before it ends, it lasts another WATCH_MS.
    await sleep(250)
    await repo.send('a1', 'watch', { task: 't1', pointer: 'main', base: 1, names: ['f'], write: true })
    await afterAlarm(repo, 250)
    expect(await stored(repo, `SELECT name FROM watches`)).toEqual([{ name: 'f' }])
    await afterAlarm(repo, 300)
    expect(await stored(repo, `SELECT name FROM watches`)).toEqual([])
    expect((await repo.integrate('a2', 't2', 1, { 'b.txt': 'f(1)\n' }, 'main', crypto.randomUUID(), { symbols: true })).body.status).toBe('integrated')
  })

  test('a repository runs gc by itself once GC_INTERVAL_MS has passed since the last one', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    await repo.put('never integrated\n')
    await afterAlarm(repo, 300)
    expect((await stored<{ kind: string }>(repo, `SELECT kind FROM log`)).map((e) => e.kind)).not.toContain('gc')
    await afterAlarm(repo, 2000)
    const log = await stored<{ kind: string; data: string }>(repo, `SELECT kind, data FROM log WHERE kind = 'gc'`)
    expect(log).toHaveLength(1)
    // The grace (GC_GRACE_MS, a day by default) still keeps what was uploaded just now.
    expect(JSON.parse(log[0]!.data)).toMatchObject({ objects: 0 })
    await afterAlarm(repo, 300)
    expect(await stored(repo, `SELECT kind FROM log WHERE kind = 'gc'`)).toHaveLength(1)
  })
})
