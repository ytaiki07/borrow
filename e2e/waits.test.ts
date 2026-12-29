import { describe, expect, test } from 'vitest'

import { lines, Repo } from '../test/client.ts'

const wait = (task: string, req: string, targets: unknown[]) => ({ type: 'borrow', task, req, targets, wait: true })

describe('waiting for borrows on the connection', () => {
  test('a task waits for lines another task holds and is granted them when that task integrates', async () => {
    const repo = await Repo.create({ 'a.txt': lines(4) })
    await repo.task('a1', 't1')
    await repo.task('a2', 't2')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt#L1-2' }])
    const s = await repo.connection('a2')
    const r = await s.request(wait('t2', 'w1', [{ pointer: 'main', region: 'a.txt#L2-3' }]))
    expect(r).toMatchObject({ req: 'w1', status: 202, body: { status: 'waiting', req: 'w1' } })
    expect(r.body.blockers).toEqual([{ pointer: 'main', region: 'a.txt#L1-2', task: 't1', agent: 'agent-1', waiting: false }])
    await repo.integrate('a1', 't1', 1, { 'a.txt': lines(4).replace('line 1', 'one') })
    const granted = await s.next((e) => e.event === 'granted')
    expect(granted).toMatchObject({ task: 't2', req: 'w1', borrows: [{ pointer: 'main', kind: 'mut', region: 'a.txt#L2-3', base: 2 }] })
    // What it was granted on, so the agent can start editing without asking for it.
    expect(granted.at).toEqual({ main: { version: 2, files: { 'a.txt': await repo.put(lines(4).replace('line 1', 'one')) } } })
    expect((await repo.send('a2', 'task', { task: 't2' })).body.waits).toEqual([])
    // A resend of the same req answers the grant, with the same `at`.
    expect((await s.request(wait('t2', 'w1', [{ pointer: 'main', region: 'a.txt#L2-3' }]))).body.at).toEqual(granted.at)
  })

  test('heartbeats on the connection keep the task alive', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    await repo.task('a1', 't1')
    const before = (await repo.send('a1', 'task', { task: 't1' })).body.leaseUntil
    const s = await repo.connection('a1')
    await new Promise((r) => setTimeout(r, 5))
    const r = await s.request({ type: 'heartbeat', task: 't1', req: 'h1' })
    expect(r.status).toBe(200)
    expect(r.body.leaseUntil).toBeGreaterThan(before)
  })

  test('a waiting task goes first: a later borrow of a region it waits for is busy even though nobody holds that part', async () => {
    const repo = await Repo.create({ 'a.txt': lines(4) })
    await repo.task('a1', 't1')
    await repo.task('a2', 't2')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt#L1-1' }])
    const s = await repo.connection('a2')
    await s.request(wait('t2', 'w1', [{ pointer: 'main', region: 'a.txt#L1-2' }]))
    await repo.send('a1', 'release', { task: 't1' })
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt#L4-4' }])
    await s.next((e) => e.event === 'granted')
    const late = await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt#L2-2' }])
    expect(late.body.reason).toBe('busy')
    await repo.task('a1', 't3')
    const queued = await repo.send('a1', 'borrow', { task: 't3', targets: [{ pointer: 'main', region: 'a.txt#L3-4' }], wait: true })
    expect(queued.status).toBe(202)
    const behind = await repo.borrow('a2', 't2', [{ pointer: 'main', region: 'a.txt#L3-3' }])
    expect(behind.body.detail.waiting).toEqual([{ pointer: 'main', region: 'a.txt#L3-4', task: 't3', agent: 'agent-1', waiting: true }])
  })

  test('asking again for a borrow the task holds does not hold it twice', async () => {
    const repo = await Repo.create({ 'a.txt': lines(2) })
    await repo.task('a1', 't1')
    for (let i = 0; i < 3; i++) expect((await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt#L1-1' }])).status).toBe(200)
    expect((await repo.send('a1', 'task', { task: 't1' })).body.borrows).toHaveLength(1)
  })

  test('a holder hears when others want its borrow, with how many waits it holds up', async () => {
    const repo = await Repo.create({ 'a.txt': lines(4) })
    await repo.task('a1', 't1')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt#L1-2' }])
    const holder = await repo.connection('a1')
    const s = await repo.connection('a2')
    await repo.task('a2', 't2')
    await s.request(wait('t2', 'w1', [{ pointer: 'main', region: 'a.txt#L2-3' }]))
    const first = await holder.next((e) => e.event === 'contended')
    expect(first).toMatchObject({ task: 't1', pointer: 'main', region: 'a.txt#L1-2', waiting: 1 })
    await repo.task('a2', 't3')
    await repo.send('a2', 'borrow', { task: 't3', targets: [{ pointer: 'main', region: 'a.txt#L1-1' }], wait: true })
    const second = await holder.next((e) => e.event === 'contended' && e.waiting === 2)
    expect(second.since).toBe(first.since)
    await repo.task('a2', 't4')
    expect((await repo.borrow('a2', 't4', [{ pointer: 'main', region: 'a.txt#L2-2' }])).body.reason).toBe('busy')
    expect(await holder.next((e) => e.event === 'contended' && e.waiting === 2 && e !== second)).toMatchObject({ task: 't1' })
  })

  test('a task widening its own borrow is not queued behind tasks that wait for what it already holds', async () => {
    const repo = await Repo.create({ 'f.txt': lines(5) })
    await repo.task('a1', 't1')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'f.txt#L1-1' }])
    for (const t of ['t2', 't3']) {
      await repo.task('a2', t)
      expect((await repo.send('a2', 'borrow', { task: t, targets: [{ pointer: 'main', region: 'f.txt#L1-1' }], wait: true })).status).toBe(202)
    }
    const wider = await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'f.txt#L1-2' }])
    expect(wider.status).toBe(200)
    // A wait that does not overlap what t1 holds still goes first.
    await repo.task('a2', 't5')
    await repo.borrow('a2', 't5', [{ pointer: 'main', region: 'f.txt#L4-4' }])
    await repo.task('a2', 't4')
    expect((await repo.send('a2', 'borrow', { task: 't4', targets: [{ pointer: 'main', region: 'f.txt#L3-4' }], wait: true })).status).toBe(202)
    const past = await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'f.txt#L3-3' }])
    expect(past.body.reason).toBe('busy')
    expect(past.body.detail.waiting).toEqual([{ pointer: 'main', region: 'f.txt#L3-4', task: 't4', agent: 'agent-2', waiting: true }])
    // Lines that a wait asks for and t1 does not hold still go to the wait first, even when the
    // wait also asks for lines t1 holds.
    await repo.task('a2', 't6')
    expect((await repo.send('a2', 'borrow', { task: 't6', targets: [{ pointer: 'main', region: 'f.txt#L2-5' }], wait: true })).status).toBe(202)
    expect((await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'f.txt#L1-2' }, { pointer: 'main', region: 'f.txt#L5-5' }])).body.reason).toBe('busy')
  })

  test('a wait for several regions takes nothing until all of them are free, then takes them together', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n', 'b.txt': 'b\n' })
    await repo.task('a1', 't1')
    await repo.task('a1', 't3')
    await repo.task('a2', 't2')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt' }])
    await repo.borrow('a1', 't3', [{ pointer: 'main', region: 'b.txt' }])
    const s = await repo.connection('a2')
    await s.request(wait('t2', 'w1', [
      { pointer: 'main', region: 'a.txt' },
      { pointer: 'main', region: 'b.txt' },
    ]))
    await repo.send('a1', 'release', { task: 't1' })
    expect((await repo.send('a2', 'task', { task: 't2' })).body.borrows).toEqual([])
    await repo.send('a1', 'release', { task: 't3' })
    const granted = await s.next((e) => e.event === 'granted')
    expect(granted.borrows.map((b: any) => b.region)).toEqual(['a.txt', 'b.txt'])
  })

  test('sending the same request again answers with where it stands: still waiting, then granted', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    await repo.task('a1', 't1')
    await repo.task('a2', 't2')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt' }])
    const s = await repo.connection('a2')
    const first = await s.request(wait('t2', 'w1', [{ pointer: 'main', region: 'a.txt' }]))
    const again = await repo.send('a2', 'borrow', { task: 't2', req: 'w1', targets: [{ pointer: 'main', region: 'a.txt' }], wait: true })
    expect([again.status, again.body]).toEqual([202, { status: 'waiting', wait: first.body.wait, req: 'w1' }])
    await repo.send('a1', 'release', { task: 't1' })
    const after = await repo.send('a2', 'borrow', { task: 't2', req: 'w1', targets: [{ pointer: 'main', region: 'a.txt' }], wait: true })
    expect(after.status).toBe(200)
    expect(after.body.borrows.map((b: any) => b.region)).toEqual(['a.txt'])
  })

  test('a cancelled wait is not granted later', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    await repo.task('a1', 't1')
    await repo.task('a2', 't2')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt' }])
    const s = await repo.connection('a2')
    const w = await s.request(wait('t2', 'w1', [{ pointer: 'main', region: 'a.txt' }]))
    const c = await s.request({ type: 'cancel', task: 't2', wait: w.body.wait, req: 'c1' })
    expect(c.body.waits).toEqual([])
    await repo.send('a1', 'release', { task: 't1' })
    expect((await repo.send('a2', 'task', { task: 't2' })).body.borrows).toEqual([])
  })

  test('lines asked for while waiting are granted where they moved to when lines were inserted above them', async () => {
    const repo = await Repo.create({ 'a.txt': lines(3) })
    await repo.task('a1', 't1')
    await repo.task('a2', 't2')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt' }])
    const s = await repo.connection('a2')
    await s.request(wait('t2', 'w1', [{ pointer: 'main', region: 'a.txt#L2-2' }]))
    await repo.integrate('a1', 't1', 1, { 'a.txt': `new 1\nnew 2\n${lines(3)}` })
    const granted = await s.next((e) => e.event === 'granted')
    expect(granted.borrows).toEqual([{ pointer: 'main', kind: 'mut', region: 'a.txt#L4-4', base: 2, stale: false }])
  })

  test('a wait whose lines were rewritten while it waited is granted what replaced them, in the current version', async () => {
    const repo = await Repo.create({ 'a.txt': lines(5) })
    await repo.task('a1', 't1')
    await repo.task('a2', 't2')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt' }])
    const s = await repo.connection('a2')
    await s.request(wait('t2', 'w1', [{ pointer: 'main', region: 'a.txt#L2-3', base: 1 }]))
    // Line 3 becomes three lines, and lines 3 and 4 become one.
    await repo.integrate('a1', 't1', 1, { 'a.txt': 'line 1\nline 2\nx\ny\nz\nline 5\n' })
    const granted = await s.next((e) => e.event === 'granted')
    expect(granted.borrows).toEqual([{ pointer: 'main', kind: 'mut', region: 'a.txt#L2-5', base: 2, stale: false }])
  })

  test('a wait for a whole file that changed while it waited is granted the file as it is now', async () => {
    const repo = await Repo.create({ 'a.txt': lines(3) })
    await repo.task('a1', 't1')
    await repo.task('a2', 't2')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt' }])
    const s = await repo.connection('a2')
    await s.request(wait('t2', 'w1', [{ pointer: 'main', region: 'a.txt', base: 1 }]))
    await repo.integrate('a1', 't1', 1, { 'a.txt': lines(3).replace('line 2', 'two') })
    expect((await s.next((e) => e.event === 'granted')).borrows).toEqual([{ pointer: 'main', kind: 'mut', region: 'a.txt', base: 2, stale: false }])
  })

  test('a wait for lines of a file that was deleted while it waited is refused', async () => {
    const repo = await Repo.create({ 'a.txt': lines(3), 'b.txt': 'b\n' })
    await repo.task('a1', 't1')
    await repo.task('a2', 't2')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt' }])
    const s = await repo.connection('a2')
    await s.request(wait('t2', 'w1', [{ pointer: 'main', region: 'a.txt#L2-2', base: 1 }]))
    await repo.integrate('a1', 't1', 1, { 'a.txt': null })
    expect(await s.next((e) => e.event === 'refused')).toMatchObject({ task: 't2', req: 'w1', reason: 'stale-base' })
  })
})
