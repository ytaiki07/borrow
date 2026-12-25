import { describe, expect, test } from 'vitest'

import { lines, put, Repo } from '../test/client.ts'
import { session } from '../test/session.ts'

describe('pointers and tags', () => {
  test('a release pointer is promoted to a version of main by compare-and-swap and keeps its own history', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    await repo.call('admin', 'POST', '/pointers', { name: 'release', from: 'main' })
    await repo.task('a1', 't1')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt' }])
    const v = (await repo.integrate('a1', 't1', 1, { 'a.txt': 'b\n' })).body.versions.main
    expect(await repo.file('a.txt', 'release')).toBe('a\n')
    const moved = await repo.call('admin', 'POST', '/pointers/release/move', { expect: 1, to: v })
    expect(moved.body.version).toBe(v)
    expect(await repo.file('a.txt', 'release')).toBe('b\n')
  })

  test('moving a pointer back moves the lines borrowed on it, and revokes borrows whose lines were rewritten', async () => {
    const repo = await Repo.create({ 'a.txt': lines(4) })
    await repo.task('a1', 't1')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt#L1-1' }])
    const v2 = (await repo.integrate('a1', 't1', 1, { 'a.txt': `zero\n${lines(4)}` })).body.versions.main
    await repo.task('a2', 't2')
    const events = await session(repo.path, 'a2')
    await repo.borrow('a2', 't2', [
      { pointer: 'main', region: 'a.txt#L4-4' },
      { pointer: 'main', region: 'a.txt#L1-1' },
    ])
    await repo.call('admin', 'POST', '/pointers/main/move', { expect: v2, to: 1 })
    expect((await repo.call('a2', 'GET', '/tasks/t2')).body.borrows.map((b: any) => b.region)).toEqual(['a.txt#L3-3'])
    expect(await events.next((e) => e.event === 'revoked')).toMatchObject({ region: 'a.txt#L1-1', why: 'overwritten' })
    events.close()
  })

  test('a fix lands on every pointer with a tag at once, or on none', async () => {
    const repo = await Repo.create({ 'a.txt': lines(3) })
    await repo.call('admin', 'POST', '/pointers', { name: 'release/1', from: 'main' })
    await repo.call('admin', 'POST', '/pointers', { name: 'release/2', from: 'main' })
    for (const p of ['main', 'release/1', 'release/2']) await repo.call('admin', 'PUT', `/pointers/${encodeURIComponent(p)}/tags/supported`)
    expect((await repo.call('admin', 'GET', '/pointers?tag=supported')).body.map((p: any) => p.name)).toEqual(['main', 'release/1', 'release/2'])
    await repo.task('a1', 't1')
    const b = await repo.borrow('a1', 't1', [{ tag: 'supported', region: 'a.txt#L2-2' }])
    expect(b.body.borrows.map((x: any) => x.pointer)).toEqual(['main', 'release/1', 'release/2'])
    const fixed = await put(lines(3).replace('line 2', 'fixed'))
    const parts = ['main', 'release/1', 'release/2'].map((pointer) => ({ pointer, base: 1, changes: { 'a.txt': fixed } }))
    const r = await repo.call('a1', 'POST', '/tasks/t1/integrate', { op: 'fix', parts })
    expect(Object.keys(r.body.versions)).toEqual(['main', 'release/1', 'release/2'])
    for (const p of ['main', 'release/1', 'release/2']) expect(await repo.file('a.txt', p)).toBe(lines(3).replace('line 2', 'fixed'))
  })
})

describe('checks', () => {
  test('an integration into a pointer whose tag requires a check waits until a checker passes that tree', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    await repo.call('admin', 'PUT', '/pointers/main/tags/protected')
    await repo.call('admin', 'PUT', '/conditions', { tag: 'protected', check: 'ci' })
    const events = await session(repo.path, 'a1')
    await repo.task('a1', 't1')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt' }])
    const q = await repo.integrate('a1', 't1', 1, { 'a.txt': 'b\n' }, 'main', 'op-ci')
    expect(q.status).toBe(202)
    expect(q.body).toMatchObject({ status: 'queued', reason: 'checks' })
    const pending = (await repo.call('ci', 'GET', '/pending')).body
    expect(pending).toEqual([{ id: q.body.pending, task: 't1', agent: 'agent-1', reason: 'checks', trees: q.body.trees, needs: { main: ['ci'] } }])
    const tree = (await repo.call('ci', 'GET', `/trees/${q.body.trees.main}`)).body.files
    expect(Object.keys(tree)).toEqual(['a.txt'])
    await repo.call('ci', 'POST', '/checks', { tree: q.body.trees.main, name: 'ci', passed: true })
    expect(await events.next((e) => e.event === 'settled')).toMatchObject({ op: 'op-ci', outcome: { status: 'integrated' } })
    expect(await repo.file('a.txt')).toBe('b\n')
    expect((await repo.integrate('a1', 't1', 1, { 'a.txt': 'b\n' }, 'main', 'op-ci')).body.status).toBe('integrated')
    events.close()
  })
})

describe('checks on a moving pointer', () => {
  test('when two waiting integrations share a base, the second is rebuilt on top of the first and waits for its new tree', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n', 'b.txt': 'b\n' })
    await repo.call('admin', 'PUT', '/conditions', { pointer: 'main', check: 'ci' })
    await repo.task('a1', 't1')
    await repo.task('a2', 't2')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt' }])
    await repo.borrow('a2', 't2', [{ pointer: 'main', region: 'b.txt' }])
    const q1 = (await repo.integrate('a1', 't1', 1, { 'a.txt': 'A\n' })).body
    const q2 = (await repo.integrate('a2', 't2', 1, { 'b.txt': 'B\n' })).body
    await repo.call('ci', 'POST', '/checks', { tree: q1.trees.main, name: 'ci', passed: true })
    const [left] = (await repo.call('ci', 'GET', '/pending')).body
    expect(left.task).toBe('t2')
    expect(left.trees.main).not.toBe(q2.trees.main)
    expect(Object.keys((await repo.call('ci', 'GET', `/trees/${left.trees.main}`)).body.files).sort()).toEqual(['a.txt', 'b.txt'])
    await repo.call('ci', 'POST', '/checks', { tree: left.trees.main, name: 'ci', passed: true })
    expect([await repo.file('a.txt'), await repo.file('b.txt')]).toEqual(['A\n', 'B\n'])
    expect(await repo.version()).toBe(3)
  })
})

describe('code freeze', () => {
  test('integrations into a frozen pointer wait in order and land when the freeze is lifted', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n', 'b.txt': 'b\n' })
    await repo.task('a1', 't1')
    await repo.task('a2', 't2')
    const events = await session(repo.path, 'a1')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt' }])
    await repo.borrow('a2', 't2', [{ pointer: 'main', region: 'b.txt' }])
    const frozen = await repo.call('admin', 'POST', '/pointers/main/freeze', {})
    expect(frozen.body).toMatchObject({ tags: ['sys:freeze'], freeze: { paths: [''], borrow: 'allow', until: null } })
    expect(await events.next((e) => e.event === 'frozen')).toEqual({ event: 'frozen', pointer: 'main', paths: [''] })
    const q1 = await repo.integrate('a1', 't1', 1, { 'a.txt': 'A\n' })
    const q2 = await repo.integrate('a2', 't2', 1, { 'b.txt': 'B\n' })
    expect([q1.body.reason, q2.body.reason]).toEqual(['frozen', 'frozen'])
    expect(await repo.version()).toBe(1)
    expect((await repo.call('a1', 'GET', '/tasks/t1')).body.borrows).toHaveLength(1)
    const thawed = await repo.call('admin', 'DELETE', '/pointers/main/freeze')
    expect(thawed.body.tags).toEqual([])
    expect(await repo.version()).toBe(3)
    expect([await repo.file('a.txt'), await repo.file('b.txt')]).toEqual(['A\n', 'B\n'])
    expect((await repo.call('admin', 'GET', '/versions/2')).body.task).toBe('t1')
    events.close()
  })

  test('an approved change goes through a freeze while the rest keep waiting', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n', 'b.txt': 'b\n' })
    await repo.task('a1', 't1')
    await repo.task('a2', 't2')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt' }])
    await repo.borrow('a2', 't2', [{ pointer: 'main', region: 'b.txt' }])
    await repo.call('admin', 'POST', '/pointers/main/freeze', {})
    const hotfix = await repo.integrate('a1', 't1', 1, { 'a.txt': 'fix\n' })
    await repo.integrate('a2', 't2', 1, { 'b.txt': 'B\n' })
    const approved = await repo.call('admin', 'POST', `/pending/${hotfix.body.pending}/approve`)
    expect(approved.body).toEqual({ status: 'integrated', versions: { main: 2 } })
    expect([await repo.file('a.txt'), await repo.file('b.txt')]).toEqual(['fix\n', 'b\n'])
    expect((await repo.call('ci', 'GET', '/pending')).body.map((p: any) => p.task)).toEqual(['t2'])
  })

  test('a freeze on some paths leaves changes elsewhere alone', async () => {
    const repo = await Repo.create({ 'db/m.sql': 'm\n', 'a.txt': 'a\n' })
    await repo.call('admin', 'POST', '/pointers/main/freeze', { paths: ['db'] })
    await repo.task('a1', 't1')
    await repo.task('a2', 't2')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt' }])
    await repo.borrow('a2', 't2', [{ pointer: 'main', region: 'db' }])
    expect((await repo.integrate('a1', 't1', 1, { 'a.txt': 'A\n' })).body.status).toBe('integrated')
    expect((await repo.integrate('a2', 't2', 1, { 'db/m.sql': 'M\n' })).body.reason).toBe('frozen')
    expect(await repo.file('a.txt')).toBe('A\n')
  })
})
