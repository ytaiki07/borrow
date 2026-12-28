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

async function keepAlive(repo: Repo, ms: number) {
  const until = Temporal.Now.instant().add({ milliseconds: ms })
  while (Temporal.Instant.compare(Temporal.Now.instant(), until) < 0) {
    await repo.send('a1', 'heartbeat', { task: 't1' })
    // Well inside the 400 ms lease, so that a slow runner's pauses do not end the task.
    await sleep(50)
  }
}

describe('leases', () => {
  test('when an agent stops sending heartbeats its borrows are revoked and another task can take them', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    const events = await repo.connection('a1')
    await repo.task('a1', 't1')
    await repo.task('a2', 't2')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt' }])
    // t2 sends heartbeats often enough to outlive the 400 ms lease on a slow machine, while t1,
    // which sends none, runs out.
    for (let i = 0; i < 5; i++) {
      await sleep(100)
      expect((await repo.send('a2', 'heartbeat', { task: 't2' })).status).toBe(200)
    }
    expect((await repo.borrow('a2', 't2', [{ pointer: 'main', region: 'a.txt' }])).status).toBe(200)
    expect(await events.next((e) => e.event === 'revoked')).toMatchObject({ task: 't1', why: 'expired' })
    expect((await repo.send('a1', 'task', { task: 't1' })).status).toBe(404)
  })

  test('the alarm reclaims expired tasks without any request arriving', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    await repo.task('a1', 't1')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt' }])
    await afterAlarm(repo, 500)
    expect(await stored(repo, `SELECT * FROM borrows`)).toEqual([])
    const log = await stored<{ kind: string }>(repo, `SELECT kind FROM log ORDER BY seq`)
    expect(log.map((e) => e.kind).slice(-2)).toEqual(['revoke', 'expire'])
  })

  test('a borrow held longer than the limit is revoked as stalled even with heartbeats', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    const events = await repo.connection('a1')
    await repo.task('a1', 't1')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt' }])
    // Heartbeats go on until the revocation arrives: on a slow machine it can come later than
    // the 400 ms lease, and the task must still be alive to be asked about.
    let revoked = false
    const beating = (async () => {
      while (!revoked) {
        await repo.send('a1', 'heartbeat', { task: 't1' })
        await sleep(150)
      }
    })()
    const event = await events.next((e) => e.event === 'revoked')
    const after = await repo.send('a1', 'task', { task: 't1' })
    revoked = true
    await beating
    expect(event).toMatchObject({ why: 'stalled' })
    expect(after.body.borrows).toEqual([])
  })
})

describe('freezes and time', () => {
  test('time spent frozen does not count towards a stalled borrow', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    await repo.task('a1', 't1')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt' }])
    await repo.send('admin', 'freeze', { pointer: 'main' })
    await keepAlive(repo, 1400)
    await repo.send('admin', 'unfreeze', { pointer: 'main' })
    await keepAlive(repo, 300)
    expect((await repo.send('a1', 'task', { task: 't1' })).body.borrows).toHaveLength(1)
    await keepAlive(repo, 1200)
    expect((await repo.send('a1', 'task', { task: 't1' })).body.borrows).toEqual([])
  })

  test('a freeze with an end time lifts itself and lets the waiting integration land', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    await repo.task('a1', 't1')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt' }])
    const until = Temporal.Now.instant().add({ milliseconds: 300 }).toString()
    await repo.send('admin', 'freeze', { pointer: 'main', until })
    expect((await repo.integrate('a1', 't1', 1, { 'a.txt': 'b\n' })).body.reason).toBe('frozen')
    await sleep(200)
    await repo.send('a1', 'heartbeat', { task: 't1' })
    await afterAlarm(repo, 150)
    expect(await stored(repo, `SELECT name, version FROM pointers`)).toEqual([{ name: 'main', version: 2 }])
    expect(await stored(repo, `SELECT * FROM freezes`)).toEqual([])
  })
})

describe('waiting and leases', () => {
  test('when the holder stops sending heartbeats, the waiting task is granted what it held', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    await repo.task('a1', 't1')
    await repo.task('a2', 't2')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt' }])
    const s = await repo.connection('a2')
    await s.request({ type: 'borrow', task: 't2', req: 'w1', targets: [{ pointer: 'main', region: 'a.txt' }], wait: true })
    for (let i = 0; i < 4; i++) {
      await sleep(150)
      await s.request({ type: 'heartbeat', task: 't2', req: `h${i}` })
    }
    await runDurableObjectAlarm(stub(repo))
    expect(await s.next((e) => e.event === 'granted')).toMatchObject({ task: 't2', req: 'w1' })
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
