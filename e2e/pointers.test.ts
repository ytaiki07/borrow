import { describe, expect, test } from 'vitest'

import { lines, Repo } from '../test/client.ts'

describe('pointers and tags', () => {
  test('a release pointer is promoted to a version of main by compare-and-swap and keeps its own history', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    await repo.send('admin', 'createPointer', { name: 'release', from: 'main' })
    await repo.task('a1', 't1')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt' }])
    const v = (await repo.integrate('a1', 't1', 1, { 'a.txt': 'b\n' })).body.versions.main
    expect(await repo.file('a.txt', 'release')).toBe('a\n')
    const moved = await repo.send('admin', 'move', { pointer: 'release', expect: 1, to: v })
    expect(moved.body.version).toBe(v)
    expect(await repo.file('a.txt', 'release')).toBe('b\n')
  })

  test('moving a pointer back moves the lines borrowed on it, and revokes borrows whose lines were rewritten', async () => {
    const repo = await Repo.create({ 'a.txt': lines(4) })
    await repo.task('a1', 't1')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt#L1-1' }])
    const v2 = (await repo.integrate('a1', 't1', 1, { 'a.txt': `zero\n${lines(4)}` })).body.versions.main
    await repo.task('a2', 't2')
    const events = await repo.connection('a2')
    await repo.borrow('a2', 't2', [
      { pointer: 'main', region: 'a.txt#L4-4' },
      { pointer: 'main', region: 'a.txt#L1-1' },
    ])
    await repo.send('admin', 'move', { pointer: 'main', expect: v2, to: 1 })
    expect((await repo.send('a2', 'task', { task: 't2' })).body.borrows.map((b: any) => b.region)).toEqual(['a.txt#L3-3'])
    expect(await events.next((e) => e.event === 'revoked')).toMatchObject({ region: 'a.txt#L1-1', why: 'overwritten' })
  })

  test('a fix lands on every pointer with a tag at once, or on none', async () => {
    const repo = await Repo.create({ 'a.txt': lines(3) })
    await repo.send('admin', 'createPointer', { name: 'release/1', from: 'main' })
    await repo.send('admin', 'createPointer', { name: 'release/2', from: 'main' })
    for (const p of ['main', 'release/1', 'release/2']) await repo.send('admin', 'tag', { pointer: p, tag: 'supported' })
    expect((await repo.send('admin', 'pointers', { tag: 'supported' })).body.map((p: any) => p.name)).toEqual(['main', 'release/1', 'release/2'])
    await repo.task('a1', 't1')
    const b = await repo.borrow('a1', 't1', [{ tag: 'supported', region: 'a.txt#L2-2' }])
    expect(b.body.borrows.map((x: any) => x.pointer)).toEqual(['main', 'release/1', 'release/2'])
    const fixed = await repo.put(lines(3).replace('line 2', 'fixed'))
    const parts = ['main', 'release/1', 'release/2'].map((pointer) => ({ pointer, base: 1, changes: { 'a.txt': fixed } }))
    const r = await repo.send('a1', 'integrate', { task: 't1', op: 'fix', parts })
    expect(Object.keys(r.body.versions)).toEqual(['main', 'release/1', 'release/2'])
    for (const p of ['main', 'release/1', 'release/2']) expect(await repo.file('a.txt', p)).toBe(lines(3).replace('line 2', 'fixed'))
  })
})

describe('checks', () => {
  test('an integration into a pointer whose tag requires a check waits until a checker passes that tree', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    await repo.send('admin', 'tag', { pointer: 'main', tag: 'protected' })
    await repo.send('admin', 'condition', { tag: 'protected', check: 'ci' })
    const events = await repo.connection('a1')
    await repo.task('a1', 't1')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt' }])
    const q = await repo.integrate('a1', 't1', 1, { 'a.txt': 'b\n' }, 'main', 'op-ci')
    expect(q.status).toBe(202)
    expect(q.body).toMatchObject({ status: 'queued', reason: 'checks' })
    const pending = (await repo.send('ci', 'pending')).body
    // With nothing waiting ahead of it, the tree it will have is the tree it has.
    expect(pending).toEqual([{ id: q.body.pending, task: 't1', agent: 'agent-1', reason: 'checks', trees: q.body.trees, needs: { main: ['ci'] }, ahead: q.body.trees, needsAhead: { main: ['ci'] } }])
    const tree = (await repo.send('ci', 'tree', { hash: q.body.trees.main })).body.files
    expect(Object.keys(tree)).toEqual(['a.txt'])
    await repo.send('ci', 'check', { tree: q.body.trees.main, name: 'ci', passed: true })
    expect(await events.next((e) => e.event === 'settled')).toMatchObject({ op: 'op-ci', outcome: { status: 'integrated' } })
    expect(await repo.file('a.txt')).toBe('b\n')
    expect((await repo.integrate('a1', 't1', 1, { 'a.txt': 'b\n' }, 'main', 'op-ci')).body.status).toBe('integrated')
  })
})

describe('checks on a moving pointer', () => {
  test('when two waiting integrations share a base, the second is rebuilt on top of the first and waits for its new tree', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n', 'b.txt': 'b\n' })
    await repo.send('admin', 'condition', { pointer: 'main', check: 'ci' })
    await repo.task('a1', 't1')
    await repo.task('a2', 't2')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt' }])
    await repo.borrow('a2', 't2', [{ pointer: 'main', region: 'b.txt' }])
    const q1 = (await repo.integrate('a1', 't1', 1, { 'a.txt': 'A\n' })).body
    const q2 = (await repo.integrate('a2', 't2', 1, { 'b.txt': 'B\n' })).body
    await repo.send('ci', 'check', { tree: q1.trees.main, name: 'ci', passed: true })
    const [left] = (await repo.send('ci', 'pending')).body
    expect(left.task).toBe('t2')
    expect(left.trees.main).not.toBe(q2.trees.main)
    expect(Object.keys((await repo.send('ci', 'tree', { hash: left.trees.main })).body.files).sort()).toEqual(['a.txt', 'b.txt'])
    await repo.send('ci', 'check', { tree: left.trees.main, name: 'ci', passed: true })
    expect([await repo.file('a.txt'), await repo.file('b.txt')]).toEqual(['A\n', 'B\n'])
    expect(await repo.version()).toBe(3)
  })
})

describe('code freeze', () => {
  test('a freeze ends at any instant Temporal.Instant.from reads, in milliseconds', async () => {
    // Each expected value is Temporal.Instant.from(until).epochMilliseconds (Node has no Temporal yet).
    const cases: [string, number][] = [
      ['2030-01-02T03:04:05Z', Date.UTC(2030, 0, 2, 3, 4, 5)],
      ['2030-01-02t03:04z', Date.UTC(2030, 0, 2, 3, 4)],
      ['2030-01-02T12:04:05.123456789+09:00', Date.UTC(2030, 0, 2, 3, 4, 5, 123)],
      ['2030-01-02 03:04:05,5-01:30', Date.UTC(2030, 0, 2, 4, 34, 5, 500)],
      ['+002030-01-02T03:04:05Z[UTC]', Date.UTC(2030, 0, 2, 3, 4, 5)],
      ['2030-01-02T03:04:05.9999Z', Date.UTC(2030, 0, 2, 3, 4, 5, 999)],
    ]
    for (const [until, ms] of cases) {
      const repo = await Repo.create({ 'a.txt': 'a\n' })
      const r = await repo.send('admin', 'freeze', { pointer: 'main', until })
      expect([until, r.body.freeze?.until]).toEqual([until, ms])
    }
  })

  test('integrations into a frozen pointer wait in order and land when the freeze is lifted', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n', 'b.txt': 'b\n' })
    await repo.task('a1', 't1')
    await repo.task('a2', 't2')
    const events = await repo.connection('a1')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt' }])
    await repo.borrow('a2', 't2', [{ pointer: 'main', region: 'b.txt' }])
    const frozen = await repo.send('admin', 'freeze', { pointer: 'main' })
    expect(frozen.body).toMatchObject({ tags: ['sys:freeze'], freeze: { paths: [''], borrow: 'allow', until: null } })
    expect(await events.next((e) => e.event === 'frozen')).toEqual({ event: 'frozen', pointer: 'main', paths: [''] })
    const q1 = await repo.integrate('a1', 't1', 1, { 'a.txt': 'A\n' })
    const q2 = await repo.integrate('a2', 't2', 1, { 'b.txt': 'B\n' })
    expect([q1.body.reason, q2.body.reason]).toEqual(['frozen', 'frozen'])
    expect(await repo.version()).toBe(1)
    expect((await repo.send('a1', 'task', { task: 't1' })).body.borrows).toHaveLength(1)
    const thawed = await repo.send('admin', 'unfreeze', { pointer: 'main' })
    expect(thawed.body.tags).toEqual([])
    expect(await repo.version()).toBe(3)
    expect([await repo.file('a.txt'), await repo.file('b.txt')]).toEqual(['A\n', 'B\n'])
    expect((await repo.send('admin', 'version', { version: 2 })).body.task).toBe('t1')
  })

  test('an approved change goes through a freeze while the rest keep waiting', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n', 'b.txt': 'b\n' })
    await repo.task('a1', 't1')
    await repo.task('a2', 't2')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt' }])
    await repo.borrow('a2', 't2', [{ pointer: 'main', region: 'b.txt' }])
    await repo.send('admin', 'freeze', { pointer: 'main' })
    const hotfix = await repo.integrate('a1', 't1', 1, { 'a.txt': 'fix\n' })
    await repo.integrate('a2', 't2', 1, { 'b.txt': 'B\n' })
    const approved = await repo.send('admin', 'approve', { pending: hotfix.body.pending })
    expect(approved.body).toEqual({ status: 'integrated', versions: { main: 2 } })
    expect([await repo.file('a.txt'), await repo.file('b.txt')]).toEqual(['fix\n', 'b\n'])
    expect((await repo.send('ci', 'pending')).body.map((p: any) => p.task)).toEqual(['t2'])
  })

  test('a freeze on some paths leaves changes elsewhere alone', async () => {
    const repo = await Repo.create({ 'db/m.sql': 'm\n', 'a.txt': 'a\n' })
    await repo.send('admin', 'freeze', { pointer: 'main', paths: ['db'] })
    await repo.task('a1', 't1')
    await repo.task('a2', 't2')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt' }])
    await repo.borrow('a2', 't2', [{ pointer: 'main', region: 'db' }])
    expect((await repo.integrate('a1', 't1', 1, { 'a.txt': 'A\n' })).body.status).toBe('integrated')
    expect((await repo.integrate('a2', 't2', 1, { 'db/m.sql': 'M\n' })).body.reason).toBe('frozen')
    expect(await repo.file('a.txt')).toBe('A\n')
  })
})

describe('destroying a repository', () => {
  test('a destroyed repository forgets everything, tells the connected agents, and can be initialized again', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    await repo.task('a1', 't1')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt' }])
    const agent = await repo.connection('a1')
    expect((await repo.send('admin', 'destroy', { confirm: 'destroy' })).body).toEqual({ destroyed: true, objects: 1 })
    expect(await agent.next((e) => e.event === 'destroyed')).toEqual({ event: 'destroyed' })
    expect((await repo.send('admin', 'pointers')).body).toEqual([])
    expect((await repo.send('admin', 'log')).body).toEqual([])
    expect((await repo.send('admin', 'init', { pointer: 'main', files: {} })).status).toBe(200)
  })
})

describe('reading the record', () => {
  test('the log comes a page at a time, and a page is at most 1000 entries', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    for (const t of ['t1', 't2', 't3']) await repo.task('a1', t)
    const first = (await repo.send('admin', 'log', { limit: 2 })).body
    expect(first.map((e: any) => e.kind)).toEqual(['init', 'open'])
    const rest = (await repo.send('admin', 'log', { after: first[1].seq })).body
    expect(rest.map((e: any) => e.kind)).toEqual(['open', 'open'])
    for (const limit of [0, 1001, 1.5]) expect((await repo.send('admin', 'log', { limit })).body.reason).toBe('bad-limit')
  })
})

describe('withdrawing a waiting integration', () => {
  test('the task can take back its own waiting integration, which then settles as withdrawn and keeps the borrows', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    await repo.send('admin', 'condition', { pointer: 'main', check: 'ci' })
    await repo.task('a1', 't1')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt' }])
    const q = await repo.integrate('a1', 't1', 1, { 'a.txt': 'b\n' }, 'main', 'op-1')
    expect(q.status).toBe(202)
    await repo.task('a2', 't2')
    expect((await repo.send('a2', 'withdraw', { task: 't2', op: 'op-1' })).body.reason).toBe('no-such-pending')
    expect((await repo.send('a1', 'withdraw', { task: 't1', op: 'nope' })).status).toBe(404)
    const w = await repo.send('a1', 'withdraw', { task: 't1', op: 'op-1' })
    expect([w.status, w.body]).toEqual([200, { status: 'rejected', reason: 'withdrawn' }])
    expect((await repo.send('ci', 'pending')).body).toEqual([])
    expect((await repo.integrate('a1', 't1', 1, { 'a.txt': 'b\n' }, 'main', 'op-1')).body).toEqual({ status: 'rejected', reason: 'withdrawn' })
    expect((await repo.send('a1', 'task', { task: 't1' })).body.borrows).toHaveLength(1)
    expect(await repo.version()).toBe(1)
  })
})

describe('telling checkers what to check', () => {
  test('a checker hears which tree a waiting integration needs, and again when one that landed first changes it', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n', 'b.txt': 'b\n' })
    await repo.send('admin', 'condition', { pointer: 'main', check: 'ci' })
    const ci = await repo.connection('ci')
    await repo.task('a1', 't1')
    await repo.task('a2', 't2')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt' }])
    await repo.borrow('a2', 't2', [{ pointer: 'main', region: 'b.txt' }])
    const one = await repo.integrate('a1', 't1', 1, { 'a.txt': 'A\n' }, 'main', 'op-1')
    const two = await repo.integrate('a2', 't2', 1, { 'b.txt': 'B\n' }, 'main', 'op-2')
    const first = await ci.next((e) => e.event === 'checks-needed' && e.task === 't1')
    expect(first).toMatchObject({ pending: one.body.pending, trees: { main: one.body.trees.main }, needs: { main: ['ci'] } })
    const before = (await ci.next((e) => e.event === 'checks-needed' && e.task === 't2')).trees.main
    expect(before).toBe(two.body.trees.main)

    // t1 goes in first, so t2's tree is planned again on top of it.
    await repo.send('ci', 'check', { tree: one.body.trees.main, name: 'ci', passed: true })
    const again = await ci.next((e) => e.event === 'checks-needed' && e.task === 't2' && e.trees.main !== before)
    // The pass for the tree t2 had before counts for nothing now.
    await repo.send('ci', 'check', { tree: before, name: 'ci', passed: true })
    expect(await repo.version()).toBe(2)
    await repo.send('ci', 'check', { tree: again.trees.main, name: 'ci', passed: true })
    expect(await repo.version()).toBe(3)
    expect(await repo.file('a.txt')).toBe('A\n')
    expect(await repo.file('b.txt')).toBe('B\n')
  })
})

describe('asking what became of an integration', () => {
  test('outcome answers the settled outcome, queued while it waits, and 404 for an op the server never took', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n', 'b.txt': 'b\n' })
    await repo.task('a1', 't1')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt' }])
    await repo.integrate('a1', 't1', 1, { 'a.txt': 'A\n' }, 'main', 'op-done')
    expect((await repo.send('a1', 'outcome', { task: 't1', op: 'op-done' })).body).toEqual({ status: 'integrated', versions: { main: 2 } })
    expect((await repo.send('a1', 'outcome', { task: 't1', op: 'op-never' })).body.reason).toBe('no-such-op')
    await repo.task('a2', 't2')
    expect((await repo.send('a2', 'outcome', { task: 't1', op: 'op-done' })).status).toBe(403)

    await repo.send('admin', 'condition', { pointer: 'main', check: 'ci' })
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'b.txt' }])
    expect((await repo.integrate('a1', 't1', 2, { 'b.txt': 'B\n' }, 'main', 'op-wait')).status).toBe(202)
    expect((await repo.send('a1', 'outcome', { task: 't1', op: 'op-wait' })).body).toMatchObject({ status: 'queued', reason: 'checks' })
  })
})

describe('testing ahead', () => {
  test('a waiting integration also names the tree it will have once those before it go in, and a pass for it lets it in at once', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n', 'b.txt': 'b\n', 'c.txt': 'c\n' })
    await repo.send('admin', 'condition', { pointer: 'main', check: 'ci' })
    const ci = await repo.connection('ci')
    for (const [who, task, file] of [['a1', 't1', 'a.txt'], ['a2', 't2', 'b.txt'], ['a1', 't3', 'c.txt']] as const) {
      await repo.task(who, task)
      await repo.borrow(who, task, [{ pointer: 'main', region: file }])
    }
    const one = await repo.integrate('a1', 't1', 1, { 'a.txt': 'A\n' }, 'main', 'op-1')
    const two = await repo.integrate('a2', 't2', 1, { 'b.txt': 'B\n' }, 'main', 'op-2')
    const three = await repo.integrate('a1', 't3', 1, { 'c.txt': 'C\n' }, 'main', 'op-3')
    const pending = (await repo.send('ci', 'pending')).body as { ahead: { main: string }; trees: { main: string }; needsAhead: { main: string[] } }[]
    expect(pending.map((p) => p.trees.main)).toEqual([one.body.trees.main, two.body.trees.main, three.body.trees.main])
    // The first has nothing ahead of it; the others are worked out on top of those before them.
    expect(pending[0]!.ahead.main).toBe(one.body.trees.main)
    expect(pending[1]!.ahead.main).not.toBe(two.body.trees.main)
    expect(pending[2]!.needsAhead).toEqual({ main: ['ci'] })
    const heard = await ci.next((e) => e.event === 'checks-needed' && e.task === 't3' && e.ahead.main === pending[2]!.ahead.main)
    expect(heard.needsAhead).toEqual({ main: ['ci'] })

    // The checker tests all three trees at once; the later ones go in as soon as the first does.
    await repo.send('ci', 'check', { tree: pending[2]!.ahead.main, name: 'ci', passed: true })
    await repo.send('ci', 'check', { tree: pending[1]!.ahead.main, name: 'ci', passed: true })
    expect(await repo.version()).toBe(1)
    await repo.send('ci', 'check', { tree: pending[0]!.ahead.main, name: 'ci', passed: true })
    expect(await repo.version()).toBe(4)
    for (const [file, text] of [['a.txt', 'A\n'], ['b.txt', 'B\n'], ['c.txt', 'C\n']]) expect(await repo.file(file!)).toBe(text)
    expect((await repo.send('ci', 'pending')).body).toEqual([])
  })

  test('when one ahead is withdrawn, those after it are worked out again without it', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n', 'b.txt': 'b\n' })
    await repo.send('admin', 'condition', { pointer: 'main', check: 'ci' })
    await repo.task('a1', 't1')
    await repo.task('a2', 't2')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt' }])
    await repo.borrow('a2', 't2', [{ pointer: 'main', region: 'b.txt' }])
    await repo.integrate('a1', 't1', 1, { 'a.txt': 'A\n' }, 'main', 'op-1')
    const two = await repo.integrate('a2', 't2', 1, { 'b.txt': 'B\n' }, 'main', 'op-2')
    const before = ((await repo.send('ci', 'pending')).body as { ahead: { main: string } }[])[1]!.ahead.main
    expect(before).not.toBe(two.body.trees.main)
    await repo.send('a1', 'withdraw', { task: 't1', op: 'op-1' })
    const after = ((await repo.send('ci', 'pending')).body as { ahead: { main: string } }[])[0]!.ahead.main
    expect(after).toBe(two.body.trees.main)
  })
})
