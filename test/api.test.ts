import { describe, expect, test } from 'vitest'

import { call, hashOf, lines, put, Repo } from './client.ts'
import { session } from './session.ts'

describe('authentication and roles', () => {
  test('a request without a known token is refused', async () => {
    expect((await call(null, 'GET', '/repos/x/pointers')).status).toBe(401)
    expect((await call('nobody' as never, 'GET', '/repos/x/pointers')).status).toBe(401)
  })

  test('an agent cannot initialize a repository, move pointers, tag or freeze', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    expect((await call('a1', 'POST', `/repos/r-other/init`, { pointer: 'main', files: {} })).status).toBe(403)
    expect((await repo.call('a1', 'POST', '/pointers/main/move', { expect: 1, to: 1 })).status).toBe(403)
    expect((await repo.call('a1', 'PUT', '/pointers/main/tags/x')).status).toBe(403)
    expect((await repo.call('a1', 'POST', '/pointers/main/freeze', {})).status).toBe(403)
    expect((await repo.call('ci', 'POST', '/tasks', { task: 't' })).status).toBe(403)
  })

  test('an agent cannot act on the task of another agent', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    await repo.task('a1', 't1')
    expect((await repo.call('a2', 'POST', '/tasks', { task: 't1' })).body.reason).toBe('task-owned-by-another-agent')
    expect((await repo.borrow('a2', 't1', [{ pointer: 'main', region: 'a.txt' }])).status).toBe(403)
  })
})

describe('objects and initialization', () => {
  test('an object whose bytes do not match its name is refused', async () => {
    const hash = await hashOf('x')
    expect((await call('a1', 'PUT', `/objects/${hash}`, 'y')).body.reason).toBe('hash-mismatch')
    expect((await call('a1', 'PUT', '/objects/abc', 'y')).body.reason).toBe('bad-hash')
  })

  test('a repository is initialized only once and only from stored objects', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    expect((await repo.call('admin', 'POST', '/init', { pointer: 'main', files: {} })).body.reason).toBe('already-initialized')
    const fresh = new Repo()
    const missing = await hashOf('never stored')
    expect((await fresh.call('admin', 'POST', '/init', { pointer: 'main', files: { a: missing } })).body.reason).toBe('missing-object')
    expect((await fresh.call('admin', 'POST', '/init', { pointer: 'main', files: { '../a': missing } })).body.reason).toBe('bad-path')
  })
})

describe('borrowing', () => {
  test('an overlapping &mut held by another task is refused with its holder', async () => {
    const repo = await Repo.create({ 'a.txt': lines(10) })
    await repo.task('a1', 't1')
    await repo.task('a2', 't2')
    expect((await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt#L3-5' }])).status).toBe(200)
    const r = await repo.borrow('a2', 't2', [{ pointer: 'main', region: 'a.txt#L5-6' }])
    expect(r.status).toBe(409)
    expect(r.body).toEqual({
      reason: 'busy',
      detail: { holders: [{ pointer: 'main', region: 'a.txt#L3-5', task: 't1', agent: 'agent-1', waiting: false }], waiting: [] },
    })
  })

  test('borrowing several regions takes none of them when one is busy', async () => {
    const repo = await Repo.create({ 'a.txt': lines(10), 'b.txt': 'b\n' })
    await repo.task('a1', 't1')
    await repo.task('a2', 't2')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'b.txt' }])
    const r = await repo.borrow('a2', 't2', [
      { pointer: 'main', region: 'a.txt#L1-2' },
      { pointer: 'main', region: 'b.txt' },
    ])
    expect(r.body.reason).toBe('busy')
    expect((await repo.call('a2', 'GET', '/tasks/t2')).body.borrows).toEqual([])
  })

  test('a parent directory overlaps a file inside it', async () => {
    const repo = await Repo.create({ 'src/a.txt': 'a\n' })
    await repo.task('a1', 't1')
    await repo.task('a2', 't2')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'src' }])
    expect((await repo.borrow('a2', 't2', [{ pointer: 'main', region: 'src/a.txt#L1-1' }])).body.reason).toBe('busy')
  })

  test('the same pointer and lines on two different pointers do not conflict, but one request cannot overlap itself', async () => {
    const repo = await Repo.create({ 'a.txt': lines(4) })
    await repo.call('admin', 'POST', '/pointers', { name: 'release', from: 'main' })
    await repo.task('a1', 't1')
    await repo.task('a2', 't2')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt' }])
    expect((await repo.borrow('a2', 't2', [{ pointer: 'release', region: 'a.txt' }])).status).toBe(200)
    const self = await repo.borrow('a1', 't1', [
      { pointer: 'release', region: 'a.txt#L1-2' },
      { pointer: 'release', region: 'a.txt#L2-3' },
    ])
    expect(self.body.reason).toBe('overlapping-targets')
  })

  test('lines past the end of the file, lines of a binary file and malformed regions are refused', async () => {
    const repo = await Repo.create({ 'a.txt': lines(3), 'b.bin': new Uint8Array([1, 0, 2]) })
    await repo.task('a1', 't1')
    expect((await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt#L3-4' }])).body.reason).toBe('out-of-range')
    expect((await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt#L4-3' }])).status).toBe(200)
    expect((await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'b.bin#L1-1' }])).body.reason).toBe('not-lineable')
    expect((await repo.borrow('a1', 't1', [{ pointer: 'main', region: '/a.txt' }])).body.reason).toBe('bad-region')
    expect((await repo.borrow('a1', 't1', [{ tag: 'nothing', region: 'a.txt' }])).body.reason).toBe('no-pointer-with-tag')
  })

  test('borrowing from an old base is refused when the borrowed lines changed since', async () => {
    const repo = await Repo.create({ 'a.txt': lines(5) })
    const base = await repo.version()
    await repo.task('a1', 't1')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt#L2-2' }])
    await repo.integrate('a1', 't1', base, { 'a.txt': lines(5).replace('line 2', 'two') })
    await repo.task('a2', 't2')
    const r = await repo.borrow('a2', 't2', [{ pointer: 'main', region: 'a.txt#L1-3', base }])
    expect(r.body.reason).toBe('stale-base')
    expect((await repo.borrow('a2', 't2', [{ pointer: 'main', region: 'a.txt', base }])).body.reason).toBe('stale-base')
  })
})

describe('integrating', () => {
  test('a change outside the borrowed lines is refused', async () => {
    const repo = await Repo.create({ 'a.txt': lines(5) })
    const base = await repo.version()
    await repo.task('a1', 't1')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt#L1-2' }])
    const r = await repo.integrate('a1', 't1', base, { 'a.txt': lines(5).replace('line 4', 'four') })
    expect(r.status).toBe(409)
    expect(r.body).toEqual({ status: 'rejected', reason: 'uncovered', detail: { pointer: 'main', path: 'a.txt' } })
  })

  test('creating or deleting a file needs the whole file, and an unborrowed file is refused', async () => {
    const repo = await Repo.create({ 'a.txt': lines(3) })
    const base = await repo.version()
    await repo.task('a1', 't1')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt#L1-3' }])
    expect((await repo.integrate('a1', 't1', base, { 'a.txt': null })).body.reason).toBe('uncovered')
    expect((await repo.integrate('a1', 't1', base, { 'new.txt': 'n\n' })).body.reason).toBe('uncovered')
  })

  test('a whole-file change is refused when the file changed on the pointer after the base', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    const base = await repo.version()
    await repo.task('a1', 't1')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt' }])
    await repo.integrate('a1', 't1', base, { 'a.txt': 'b\n' })
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt' }])
    expect((await repo.integrate('a1', 't1', base, { 'a.txt': 'c\n' })).body.reason).toBe('stale-path')
  })

  test('a change identical to the pointer is refused as empty', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    await repo.task('a1', 't1')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt' }])
    expect((await repo.integrate('a1', 't1', await repo.version(), { 'a.txt': 'a\n' })).body.reason).toBe('no-changes')
  })

  test('a task whose & dependency changed cannot integrate until it reads again', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n', 'b.txt': 'b\n' })
    const base = await repo.version()
    await repo.task('a1', 't1')
    await repo.task('a2', 't2')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'b.txt' }], 'shared')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt' }])
    await repo.borrow('a2', 't2', [{ pointer: 'main', region: 'b.txt' }])
    await repo.integrate('a2', 't2', base, { 'b.txt': 'B\n' })
    const r = await repo.integrate('a1', 't1', base, { 'a.txt': 'A\n' })
    expect(r.body).toEqual({ status: 'rejected', reason: 'dependency-changed', detail: { regions: ['b.txt'] } })
  })

  test('a failed required check rejects the integration', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    await repo.call('admin', 'PUT', '/conditions', { pointer: 'main', check: 'ci' })
    const base = await repo.version()
    await repo.task('a1', 't1')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt' }])
    const q = await repo.integrate('a1', 't1', base, { 'a.txt': 'b\n' })
    expect(q.body.reason).toBe('checks')
    await repo.call('ci', 'POST', '/checks', { tree: q.body.trees.main, name: 'ci', passed: false })
    expect((await repo.call('a1', 'GET', '/tasks/t1')).body.pending).toEqual([])
    expect(await repo.file('a.txt')).toBe('a\n')
  })

  test('malformed integrations are refused before anything is checked', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    await repo.task('a1', 't1')
    const send = (body: unknown) => repo.call('a1', 'POST', '/tasks/t1/integrate', body)
    expect((await send({ pointer: 'main', base: 1, changes: {} })).body.reason).toBe('bad-op')
    expect((await send({ op: 'x', pointer: 'main', base: 1, changes: { 'a.txt#L1': null } })).body.reason).toBe('bad-path')
    expect((await send({ op: 'x', pointer: 'main', base: 1, changes: { 'a.txt': 'zz' } })).body.reason).toBe('bad-hash')
    expect((await send({ op: 'x', parts: [] })).body.reason).toBe('bad-parts')
    const part = { pointer: 'main', base: 1, changes: { 'a.txt': await put('b\n') } }
    expect((await send({ op: 'x', parts: [part, part] })).body.reason).toBe('duplicate-pointer')
  })
})

describe('pointers, tags and freezes', () => {
  test('moving a pointer requires the version it is expected to be at', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    const r = await repo.call('admin', 'POST', '/pointers/main/move', { expect: 99, to: 1 })
    expect(r.body).toEqual({ reason: 'moved', detail: { version: 1 } })
  })

  test('a moved-to version must pass the checks the pointer requires', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    await repo.call('admin', 'POST', '/pointers', { name: 'release', from: 'main' })
    await repo.call('admin', 'PUT', '/pointers/release/tags/protected')
    await repo.call('admin', 'PUT', '/conditions', { tag: 'protected', check: 'qa' })
    await repo.task('a1', 't1')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt' }])
    const v = (await repo.integrate('a1', 't1', 1, { 'a.txt': 'b\n' })).body.versions.main
    const r = await repo.call('admin', 'POST', '/pointers/release/move', { expect: 1, to: v })
    expect(r.body).toEqual({ reason: 'checks-required', detail: { missing: ['qa'], failed: [] } })
  })

  test('tags in the sys: namespace cannot be set by hand, and pointer names are restricted', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    expect((await repo.call('admin', 'PUT', '/pointers/main/tags/sys:freeze')).body.reason).toBe('reserved-tag')
    expect((await repo.call('admin', 'POST', '/pointers', { name: 'a b', from: 'main' })).body.reason).toBe('bad-pointer-name')
    expect((await repo.call('admin', 'POST', '/pointers', { name: 'main', from: 'main' })).body.reason).toBe('pointer-exists')
  })

  test('a freeze that rejects borrows refuses &mut inside its paths only', async () => {
    const repo = await Repo.create({ 'db/m.sql': 'm\n', 'a.txt': 'a\n' })
    await repo.call('admin', 'POST', '/pointers/main/freeze', { paths: ['db'], borrow: 'reject' })
    await repo.task('a1', 't1')
    expect((await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'db/m.sql' }])).body.reason).toBe('frozen')
    expect((await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt' }])).status).toBe(200)
    expect((await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'db' }], 'shared')).status).toBe(200)
  })

  test('a frozen pointer cannot be frozen twice, moved without approval, or frozen on lines', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    expect((await repo.call('admin', 'POST', '/pointers/main/freeze', { paths: ['a.txt#L1-1'] })).body.reason).toBe('bad-region')
    await repo.call('admin', 'POST', '/pointers/main/freeze', {})
    expect((await repo.call('admin', 'POST', '/pointers/main/freeze', {})).body.reason).toBe('already-frozen')
    expect((await repo.call('admin', 'POST', '/pointers/main/move', { expect: 1, to: 1 })).body.reason).toBe('frozen')
    await repo.call('admin', 'DELETE', '/pointers/main/freeze')
    expect((await repo.call('admin', 'DELETE', '/pointers/main/freeze')).body.reason).toBe('not-frozen')
  })
})

describe('waiting for borrows', () => {
  test('a task already waiting cannot borrow anything else until the wait ends', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n', 'b.txt': 'b\n' })
    await repo.task('a1', 't1')
    await repo.task('a2', 't2')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt' }])
    await repo.call('a2', 'POST', '/tasks/t2/borrow', { targets: [{ pointer: 'main', region: 'a.txt' }], wait: true })
    expect((await repo.borrow('a2', 't2', [{ pointer: 'main', region: 'b.txt' }])).body.reason).toBe('waiting')
  })

  test('a wait that would close a cycle of tasks waiting on each other is refused as a deadlock', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n', 'b.txt': 'b\n' })
    await repo.task('a1', 't1')
    await repo.task('a2', 't2')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt' }])
    await repo.borrow('a2', 't2', [{ pointer: 'main', region: 'b.txt' }])
    const w1 = await repo.call('a1', 'POST', '/tasks/t1/borrow', { targets: [{ pointer: 'main', region: 'b.txt' }], wait: true })
    expect(w1.status).toBe(202)
    const w2 = await repo.call('a2', 'POST', '/tasks/t2/borrow', { targets: [{ pointer: 'main', region: 'a.txt' }], wait: true })
    expect(w2.status).toBe(409)
    expect(w2.body.reason).toBe('deadlock')
  })

  test('a & never waits, and only an existing wait of the task can be cancelled', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    await repo.task('a1', 't1')
    const r = await repo.call('a1', 'POST', '/tasks/t1/borrow', { kind: 'shared', targets: [{ pointer: 'main', region: 'a.txt' }], wait: true })
    expect(r.body.reason).toBe('shared-never-waits')
    expect((await repo.call('a1', 'DELETE', '/tasks/t1/waits/99')).body.reason).toBe('no-such-wait')
  })

  test('a message on the connection that is not JSON, of an unknown type or for no task is refused', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    await repo.task('a1', 't1')
    const s = await session(repo.path, 'a1')
    expect(await s.request('not json')).toMatchObject({ status: 400, body: { reason: 'bad-message' } })
    expect(await s.request({ req: 'r1', type: 'dance', task: 't1' })).toMatchObject({ req: 'r1', status: 400, body: { reason: 'bad-message' } })
    expect(await s.request({ req: 'r2', type: 'heartbeat' })).toMatchObject({ status: 400, body: { reason: 'bad-task' } })
    expect(await s.request({ req: 'r3', type: 'heartbeat', task: 'nope' })).toMatchObject({ status: 404, body: { reason: 'no-such-task' } })
    s.close()
  })

  test('a checker cannot use the connection to borrow', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    const s = await session(repo.path, 'ci')
    expect(await s.request({ req: 'r1', type: 'heartbeat', task: 't1' })).toMatchObject({ status: 403 })
    s.close()
  })
})
