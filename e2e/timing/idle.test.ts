import { env } from 'cloudflare:workers'
import { runDurableObjectAlarm } from 'cloudflare:test'
import { describe, expect, test } from 'vitest'

import { Repo } from '../../test/client.ts'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

const stub = (repo: Repo) => env.REPO.get(env.REPO.idFromName(repo.path.split('/')[2]!))

// Heartbeats for both tasks, well inside the 400 ms lease, while `also` runs between them.
async function alive(repo: Repo, ms: number, also: () => Promise<unknown> = async () => {}) {
  const until = Date.now() + ms
  while (Date.now() < until) {
    await repo.send('a1', 'heartbeat', { task: 't1' })
    await repo.send('a2', 'heartbeat', { task: 't2' })
    await also()
    await sleep(50)
  }
}

const wait = (task: string, req: string, region: string) => ({ type: 'borrow', task, req, targets: [{ pointer: 'main', region }], wait: true })

// CONTENDED_IDLE_MS is 700 here (vitest.config.ts), MAX_BORROW_MS 1200.
describe('a borrow others wait for while its task does nothing but heartbeats', () => {
  test('is taken back once the time has passed since the wait began, and the wait is granted', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\nb\n' })
    const holder = await repo.connection('a1')
    await repo.task('a1', 't1')
    await repo.task('a2', 't2')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt#L1-1' }])
    const s = await repo.connection('a2')
    expect((await s.request(wait('t2', 'w1', 'a.txt#L1-1'))).status).toBe(202)
    const heard = await holder.next((e) => e.event === 'contended')
    expect(heard).toMatchObject({ task: 't1', waiting: 1 })
    // It says when the borrow may be taken back: CONTENDED_IDLE_MS after the wait began.
    expect(heard.until).toBe(heard.since + 700)
    expect(heard.in).toBeGreaterThan(500)
    expect(heard.in).toBeLessThanOrEqual(700)
    const task = (await repo.send('a1', 'task', { task: 't1' })).body
    expect(task.contended).toEqual([{ pointer: 'main', region: 'a.txt#L1-1', waiting: 1, until: heard.until, in: expect.any(Number) }])
    await alive(repo, 400)
    await runDurableObjectAlarm(stub(repo))
    expect((await repo.send('a1', 'task', { task: 't1' })).body.borrows).toHaveLength(1)
    await alive(repo, 450)
    await runDurableObjectAlarm(stub(repo))
    expect(await holder.next((e) => e.event === 'revoked')).toMatchObject({ task: 't1', region: 'a.txt#L1-1', why: 'idle' })
    expect(await s.next((e) => e.event === 'granted')).toMatchObject({ task: 't2', req: 'w1' })
  })

  test('stays while nobody waits for it', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\nb\n' })
    await repo.task('a1', 't1')
    await repo.task('a2', 't2')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt#L1-1' }])
    await alive(repo, 900)
    await runDurableObjectAlarm(stub(repo))
    expect((await repo.send('a1', 'task', { task: 't1' })).body.borrows).toHaveLength(1)
  })

  test('stays while its task keeps borrowing', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\nb\n', 'b.txt': 'b\n' })
    await repo.task('a1', 't1')
    await repo.task('a2', 't2')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt#L1-1' }])
    await repo.send('a2', 'borrow', { task: 't2', targets: [{ pointer: 'main', region: 'a.txt#L1-1' }], wait: true })
    let n = 0
    await alive(repo, 900, async () => {
      if (n++ % 4 === 0) await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'b.txt' }])
    })
    await runDurableObjectAlarm(stub(repo))
    const kept = (await repo.send('a1', 'task', { task: 't1' })).body.borrows.map((b: { region: string }) => b.region)
    expect(kept).toContain('a.txt#L1-1')
  })
})
