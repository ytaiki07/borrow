import { env } from 'cloudflare:workers'
import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test'
import { describe, expect, test } from 'vitest'

import { Repo } from '../../test/client.ts'
import { session } from '../../test/session.ts'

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
    await repo.call('a1', 'POST', '/tasks/t1/heartbeat')
    await sleep(150)
  }
}

describe('leases', () => {
  test('when an agent stops sending heartbeats its borrows are revoked and another task can take them', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    const events = await session(repo.path, 'a1')
    await repo.task('a1', 't1')
    await repo.task('a2', 't2')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt' }])
    await sleep(250)
    await repo.call('a2', 'POST', '/tasks/t2/heartbeat')
    await sleep(250)
    expect((await repo.borrow('a2', 't2', [{ pointer: 'main', region: 'a.txt' }])).status).toBe(200)
    expect(await events.next((e) => e.event === 'revoked')).toMatchObject({ task: 't1', why: 'expired' })
    expect((await repo.call('a1', 'GET', '/tasks/t1')).status).toBe(404)
    events.close()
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
    const events = await session(repo.path, 'a1')
    await repo.task('a1', 't1')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt' }])
    await keepAlive(repo, 1400)
    expect(await events.next((e) => e.event === 'revoked')).toMatchObject({ why: 'stalled' })
    expect((await repo.call('a1', 'GET', '/tasks/t1')).body.borrows).toEqual([])
    events.close()
  })
})

describe('freezes and time', () => {
  test('time spent frozen does not count towards a stalled borrow', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    await repo.task('a1', 't1')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt' }])
    await repo.call('admin', 'POST', '/pointers/main/freeze', {})
    await keepAlive(repo, 1400)
    await repo.call('admin', 'DELETE', '/pointers/main/freeze')
    await keepAlive(repo, 300)
    expect((await repo.call('a1', 'GET', '/tasks/t1')).body.borrows).toHaveLength(1)
    await keepAlive(repo, 1200)
    expect((await repo.call('a1', 'GET', '/tasks/t1')).body.borrows).toEqual([])
  })

  test('a freeze with an end time lifts itself and lets the waiting integration land', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    await repo.task('a1', 't1')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt' }])
    const until = Temporal.Now.instant().add({ milliseconds: 300 }).toString()
    await repo.call('admin', 'POST', '/pointers/main/freeze', { until })
    expect((await repo.integrate('a1', 't1', 1, { 'a.txt': 'b\n' })).body.reason).toBe('frozen')
    await sleep(200)
    await repo.call('a1', 'POST', '/tasks/t1/heartbeat')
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
    const s = await session(repo.path, 'a2')
    await s.request({ type: 'borrow', task: 't2', req: 'w1', targets: [{ pointer: 'main', region: 'a.txt' }], wait: true })
    for (let i = 0; i < 4; i++) {
      await sleep(150)
      await s.request({ type: 'heartbeat', task: 't2', req: `h${i}` })
    }
    await runDurableObjectAlarm(stub(repo))
    expect(await s.next((e) => e.event === 'granted')).toMatchObject({ task: 't2', req: 'w1' })
    s.close()
  })
})
