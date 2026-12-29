import { target } from '#target'
import { describe, expect, test } from 'vitest'

import { as, hashOf, lines, objects, Repo } from './client.ts'
import { connect } from './session.ts'

describe('routes, names and roles', () => {
  test('a repository is reached only by a WebSocket connection, and only at its own path', async () => {
    expect((await objects('/repos/x', 'GET', 'x')).status).toBe(400)
    expect((await objects('/repos/a%20b', 'GET', await hashOf('x'))).status).toBe(404)
    expect((await target.request(`/objects/${await hashOf('x')}`)).status).toBe(404)
    const plain = await target.request('/repos/x', { headers: as('a1') })
    expect([plain.status, await plain.json()]).toEqual([426, { reason: 'websocket-required' }])
    expect((await connect('/repos/x/pointers', 'a1')).status).toBe(404)
  })

  test('a repository name that could escape its directory is not a route', async () => {
    for (const name of ['..', '.', '.hidden', 'a%2Fb', 'x'.repeat(129)]) expect((await connect(`/repos/${name}`, 'a1')).status).toBe(404)
    const longest = await connect(`/repos/${'x'.repeat(128)}`, 'a1')
    expect(longest.status).toBe(101)
    longest.socket!.close()
  })

  test('the health check and contents need nobody to say who they are', async () => {
    const res = await target.request('/healthz')
    expect([res.status, await res.json()]).toEqual([200, { ok: true }])
    expect((await objects('/repos/x', 'GET', await hashOf('x'))).status).toBe(404)
  })

  test('a connection that gives no name, or a role other than agent, checker or admin, is refused; no role means agent', async () => {
    expect((await connect('/repos/x', {})).status).toBe(400)
    expect((await connect('/repos/x', { 'borrow-name': ' ' })).status).toBe(400)
    expect((await connect('/repos/x', { 'borrow-name': 'x', 'borrow-role': 'root' })).status).toBe(400)
    const agent = await connect('/repos/x', { 'borrow-name': 'someone' })
    expect(agent.status).toBe(101)
    agent.socket!.close()
  })

  test('an agent cannot initialize a repository, move pointers, tag or freeze', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    expect((await new Repo().send('a1', 'init', { pointer: 'main', files: {} })).status).toBe(403)
    expect((await repo.send('a1', 'move', { pointer: 'main', expect: 1, to: 1 })).status).toBe(403)
    expect((await repo.send('a1', 'tag', { pointer: 'main', tag: 'x' })).status).toBe(403)
    expect((await repo.send('a1', 'freeze', { pointer: 'main' })).status).toBe(403)
    expect((await repo.send('ci', 'open', { task: 't' })).status).toBe(403)
  })

  test('an agent cannot act on the task of another agent', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    await repo.task('a1', 't1')
    expect((await repo.send('a2', 'open', { task: 't1' })).body.reason).toBe('task-owned-by-another-agent')
    expect((await repo.borrow('a2', 't1', [{ pointer: 'main', region: 'a.txt' }])).status).toBe(403)
  })
})

describe('objects and initialization', () => {
  test('an object whose bytes do not match its name is refused', async () => {
    const hash = await hashOf('x')
    expect(await (await objects('/repos/x', 'PUT', hash, 'y')).json()).toEqual({ reason: 'hash-mismatch' })
    expect(await (await objects('/repos/x', 'PUT', 'abc', 'y')).json()).toEqual({ reason: 'bad-hash' })
  })

  test('an object stored in one repository cannot be used by another', async () => {
    const a = await Repo.create({ 'a.txt': 'shared\n' })
    const b = new Repo()
    const hash = await hashOf('shared\n')
    expect((await objects(a.path, 'GET', hash)).status).toBe(200)
    expect((await objects(b.path, 'GET', hash)).status).toBe(404)
    expect((await b.send('admin', 'init', { pointer: 'main', files: { 'a.txt': hash } })).body.reason).toBe('missing-object')
  })

  test('a repository is initialized only once and only from stored objects', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    expect((await repo.send('admin', 'init', { pointer: 'main', files: {} })).body.reason).toBe('already-initialized')
    const fresh = new Repo()
    const missing = await hashOf('never stored')
    expect((await fresh.send('admin', 'init', { pointer: 'main', files: { a: missing } })).body.reason).toBe('missing-object')
    expect((await fresh.send('admin', 'init', { pointer: 'main', files: { '../a': missing } })).body.reason).toBe('bad-path')
    for (const p of ['.git/hooks/post-checkout', 'sub/.GIT/config', '.borrow/state.json', 'a\u0000b'])
      expect((await fresh.send('admin', 'init', { pointer: 'main', files: { [p]: missing } })).body.reason, p).toBe('bad-path')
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
    expect((await repo.send('a2', 'task', { task: 't2' })).body.borrows).toEqual([])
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
    await repo.send('admin', 'createPointer', { name: 'release', from: 'main' })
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

  test('a borrow of 3,000 files finds an overlap among them, and conflicts with another task, without checking every pair', async () => {
    const files = Object.fromEntries(Array.from({ length: 3000 }, (_, i) => [`d${i % 30}/f${i}.txt`, `${i}\n`]))
    const repo = await Repo.create(files)
    await repo.task('a1', 't1')
    await repo.task('a2', 't2')
    const targets = Object.keys(files).map((region) => ({ pointer: 'main', region }))
    // A directory at the end that covers a file near the start.
    expect((await repo.borrow('a1', 't1', [...targets, { pointer: 'main', region: 'd0' }])).body.reason).toBe('overlapping-targets')
    const start = performance.now()
    expect((await repo.borrow('a1', 't1', targets)).status).toBe(200)
    expect(performance.now() - start).toBeLessThan(5000)
    const busy = await repo.borrow('a2', 't2', [{ pointer: 'main', region: 'd29' }])
    expect(busy.body.reason).toBe('busy')
    expect((await repo.borrow('a2', 't2', [{ pointer: 'main', region: 'd30' }])).status).toBe(200)
  }, 60_000)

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
  test('a task whose integration is waiting cannot queue a second one under another op', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n', 'b.txt': 'b\n' })
    const base = await repo.version()
    await repo.send('admin', 'freeze', { pointer: 'main' })
    await repo.task('a1', 't1')
    await repo.borrow('a1', 't1', [
      { pointer: 'main', region: 'a.txt' },
      { pointer: 'main', region: 'b.txt' },
    ])
    expect((await repo.integrate('a1', 't1', base, { 'a.txt': 'A\n' }, 'main', 'op-1')).status).toBe(202)
    const second = await repo.integrate('a1', 't1', base, { 'b.txt': 'B\n' }, 'main', 'op-2')
    expect([second.status, second.body.reason]).toEqual([409, 'already-pending'])
    expect((await repo.integrate('a1', 't1', base, { 'a.txt': 'A\n' }, 'main', 'op-1')).status).toBe(202)
    expect((await repo.send('a1', 'task', { task: 't1' })).body.pending).toHaveLength(1)
  })

  test("an op another task already used is refused rather than answered with that task's outcome", async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n', 'b.txt': 'b\n' })
    const base = await repo.version()
    await repo.task('a1', 't1')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt' }])
    expect((await repo.integrate('a1', 't1', base, { 'a.txt': 'A\n' }, 'main', 'op-shared')).body.status).toBe('integrated')
    await repo.task('a2', 't2')
    await repo.borrow('a2', 't2', [{ pointer: 'main', region: 'b.txt' }])
    const r = await repo.integrate('a2', 't2', base, { 'b.txt': 'B\n' }, 'main', 'op-shared')
    expect([r.status, r.body.reason]).toEqual([409, 'op-in-use'])
    expect(await repo.file('b.txt')).toBe('b\n')
  })

  test('a commit message that is not a string, or is longer than 4096 characters, is refused', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    const base = await repo.version()
    await repo.task('a1', 't1')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt' }])
    const changes = { 'a.txt': await repo.put('b\n') }
    for (const message of [42, 'x'.repeat(4097)]) {
      const r = await repo.send('a1', 'integrate', { task: 't1', op: crypto.randomUUID(), pointer: 'main', base, changes, message })
      expect([r.status, r.body.reason]).toEqual([400, 'bad-commit-message'])
    }
    expect(await repo.version()).toBe(base)
  })

  test('a push can record the version of another pointer it merges, which must exist', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    const base = await repo.version()
    await repo.task('a1', 't1')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt' }])
    const changes = { 'a.txt': await repo.put('b\n') }
    for (const [merged, reason] of [[0, 'bad-merged'], ['1', 'bad-merged'], [999, 'no-such-version']] as const) {
      const r = await repo.send('a1', 'integrate', { task: 't1', op: crypto.randomUUID(), pointer: 'main', base, changes, merged })
      expect(r.body.reason).toBe(reason)
    }
    const r = await repo.send('a1', 'integrate', { task: 't1', op: crypto.randomUUID(), pointer: 'main', base, changes, merged: base })
    expect(r.body.status).toBe('integrated')
    expect((await repo.send('admin', 'version', { version: r.body.versions.main })).body.merged).toBe(base)
    expect((await repo.send('admin', 'version', { version: base })).body.merged).toBeNull()
  })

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
    await repo.send('admin', 'condition', { pointer: 'main', check: 'ci' })
    const base = await repo.version()
    await repo.task('a1', 't1')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt' }])
    const q = await repo.integrate('a1', 't1', base, { 'a.txt': 'b\n' })
    expect(q.body.reason).toBe('checks')
    await repo.send('ci', 'check', { tree: q.body.trees.main, name: 'ci', passed: false })
    expect((await repo.send('a1', 'task', { task: 't1' })).body.pending).toEqual([])
    expect(await repo.file('a.txt')).toBe('a\n')
  })

  test('malformed integrations are refused before anything is checked', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    await repo.task('a1', 't1')
    const send = (body: unknown) => repo.send('a1', 'integrate', { task: 't1', ...(body as object) })
    expect((await send({ pointer: 'main', base: 1, changes: {} })).body.reason).toBe('bad-op')
    expect((await send({ op: 'x', pointer: 'main', base: 1, changes: { 'a.txt#L1': null } })).body.reason).toBe('bad-path')
    expect((await send({ op: 'x', pointer: 'main', base: 1, changes: { '.git/config': null } })).body.reason).toBe('bad-path')
    expect((await send({ op: 'x', pointer: 'main', base: 1, changes: { 'a.txt': 'zz' } })).body.reason).toBe('bad-hash')
    expect((await send({ op: 'x', parts: [] })).body.reason).toBe('bad-parts')
    const part = { pointer: 'main', base: 1, changes: { 'a.txt': await repo.put('b\n') } }
    expect((await send({ op: 'x', parts: [part, part] })).body.reason).toBe('duplicate-pointer')
  })
})

describe('pointers, tags and freezes', () => {
  test('a freeze whose end is not an ISO 8601 time is refused', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    for (const until of ['tomorrow', '2026-13-01T00:00:00Z', 42]) {
      const r = await repo.send('admin', 'freeze', { pointer: 'main', until })
      expect([r.status, r.body.reason]).toEqual([400, 'bad-until'])
    }
    expect((await repo.send('admin', 'pointer', { pointer: 'main' })).body.freeze).toBeNull()
  })

  test('moving a pointer requires the version it is expected to be at', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    const r = await repo.send('admin', 'move', { pointer: 'main', expect: 99, to: 1 })
    expect(r.body).toEqual({ reason: 'moved', detail: { version: 1 } })
  })

  test('a moved-to version must pass the checks the pointer requires', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    await repo.send('admin', 'createPointer', { name: 'release', from: 'main' })
    await repo.send('admin', 'tag', { pointer: 'release', tag: 'protected' })
    await repo.send('admin', 'condition', { tag: 'protected', check: 'qa' })
    await repo.task('a1', 't1')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt' }])
    const v = (await repo.integrate('a1', 't1', 1, { 'a.txt': 'b\n' })).body.versions.main
    const r = await repo.send('admin', 'move', { pointer: 'release', expect: 1, to: v })
    expect(r.body).toEqual({ reason: 'checks-required', detail: { missing: ['qa'], failed: [] } })
  })

  test('tags in the sys: namespace cannot be set by hand, and pointer names are restricted', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    expect((await repo.send('admin', 'tag', { pointer: 'main', tag: 'sys:freeze' })).body.reason).toBe('reserved-tag')
    expect((await repo.send('admin', 'createPointer', { name: 'a b', from: 'main' })).body.reason).toBe('bad-pointer-name')
    expect((await repo.send('admin', 'createPointer', { name: 'main', from: 'main' })).body.reason).toBe('pointer-exists')
  })

  test('a freeze that rejects borrows refuses &mut inside its paths only', async () => {
    const repo = await Repo.create({ 'db/m.sql': 'm\n', 'a.txt': 'a\n' })
    await repo.send('admin', 'freeze', { pointer: 'main', paths: ['db'], borrow: 'reject' })
    await repo.task('a1', 't1')
    expect((await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'db/m.sql' }])).body.reason).toBe('frozen')
    expect((await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt' }])).status).toBe(200)
    expect((await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'db' }], 'shared')).status).toBe(200)
  })

  test('a frozen pointer cannot be frozen twice, moved without approval, or frozen on lines', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    expect((await repo.send('admin', 'freeze', { pointer: 'main', paths: ['a.txt#L1-1'] })).body.reason).toBe('bad-region')
    await repo.send('admin', 'freeze', { pointer: 'main' })
    expect((await repo.send('admin', 'freeze', { pointer: 'main' })).body.reason).toBe('already-frozen')
    expect((await repo.send('admin', 'move', { pointer: 'main', expect: 1, to: 1 })).body.reason).toBe('frozen')
    await repo.send('admin', 'unfreeze', { pointer: 'main' })
    expect((await repo.send('admin', 'unfreeze', { pointer: 'main' })).body.reason).toBe('not-frozen')
  })
})

describe('waiting for borrows', () => {
  test("a req that another task already waits with is refused, and does not hand over that task's wait", async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n', 'b.txt': 'b\n' })
    await repo.task('a1', 't0')
    await repo.borrow('a1', 't0', [
      { pointer: 'main', region: 'a.txt' },
      { pointer: 'main', region: 'b.txt' },
    ])
    await repo.task('a2', 't1')
    const first = await repo.send('a2', 'borrow', { task: 't1', targets: [{ pointer: 'main', region: 'a.txt' }], wait: true, req: 'same' })
    expect(first.status).toBe(202)
    await repo.task('a1', 't2')
    const second = await repo.send('a1', 'borrow', { task: 't2', targets: [{ pointer: 'main', region: 'b.txt' }], wait: true, req: 'same' })
    expect([second.status, second.body.reason]).toEqual([409, 'req-in-use'])
    expect((await repo.send('a1', 'task', { task: 't2' })).body.waits).toEqual([])
  })

  test('a task already waiting cannot borrow anything else until the wait ends', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n', 'b.txt': 'b\n' })
    await repo.task('a1', 't1')
    await repo.task('a2', 't2')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt' }])
    await repo.send('a2', 'borrow', { task: 't2', targets: [{ pointer: 'main', region: 'a.txt' }], wait: true })
    expect((await repo.borrow('a2', 't2', [{ pointer: 'main', region: 'b.txt' }])).body.reason).toBe('waiting')
  })

  test('a wait that would close a cycle of tasks waiting on each other is refused as a deadlock', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n', 'b.txt': 'b\n' })
    await repo.task('a1', 't1')
    await repo.task('a2', 't2')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt' }])
    await repo.borrow('a2', 't2', [{ pointer: 'main', region: 'b.txt' }])
    const w1 = await repo.send('a1', 'borrow', { task: 't1', targets: [{ pointer: 'main', region: 'b.txt' }], wait: true })
    expect(w1.status).toBe(202)
    const w2 = await repo.send('a2', 'borrow', { task: 't2', targets: [{ pointer: 'main', region: 'a.txt' }], wait: true })
    expect(w2.status).toBe(409)
    expect(w2.body.reason).toBe('deadlock')
  })

  test('a & never waits, and only an existing wait of the task can be cancelled', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    await repo.task('a1', 't1')
    const r = await repo.send('a1', 'borrow', { task: 't1', kind: 'shared', targets: [{ pointer: 'main', region: 'a.txt' }], wait: true })
    expect(r.body.reason).toBe('shared-never-waits')
    expect((await repo.send('a1', 'cancel', { task: 't1', wait: 99 })).body.reason).toBe('no-such-wait')
  })

  test('a message on the connection that is not JSON, of an unknown type or for no task is refused', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    await repo.task('a1', 't1')
    const s = await repo.connection('a1')
    expect(await s.request('not json')).toMatchObject({ status: 400, body: { reason: 'bad-message' } })
    expect(await s.request({ req: 'r1', type: 'dance', task: 't1' })).toMatchObject({ req: 'r1', status: 400, body: { reason: 'bad-message' } })
    expect(await s.request({ req: 'r2', type: 'heartbeat' })).toMatchObject({ status: 400, body: { reason: 'bad-task' } })
    expect(await s.request({ req: 'r3', type: 'heartbeat', task: 'nope' })).toMatchObject({ status: 404, body: { reason: 'no-such-task' } })
  })

  test('a checker cannot use the connection to borrow', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    const s = await repo.connection('ci')
    expect(await s.request({ req: 'r1', type: 'heartbeat', task: 't1' })).toMatchObject({ status: 403 })
  })
})

describe('destroying a repository', () => {
  test('only an admin can destroy a repository, and only by saying so', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    expect((await repo.send('a1', 'destroy', { confirm: 'destroy' })).status).toBe(403)
    expect((await repo.send('admin', 'destroy')).body.reason).toBe('confirm-required')
    expect((await repo.send('admin', 'destroy', { confirm: 'yes' })).body.reason).toBe('confirm-required')
    expect(await repo.version()).toBe(1)
  })
})

describe('collecting garbage', () => {
  test('only an admin can collect garbage, with a non-negative grace', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    expect((await repo.send('a1', 'gc')).status).toBe(403)
    expect((await repo.send('admin', 'gc', { graceMs: -1 })).body.reason).toBe('bad-graceMs')
    expect((await repo.send('admin', 'gc', { graceMs: 1.5 })).body.reason).toBe('bad-graceMs')
  })

  test('an object younger than the grace is kept even when nothing refers to it', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    const loose = await repo.put('not yet used\n')
    expect((await repo.send('admin', 'gc', { graceMs: 60_000 })).body).toMatchObject({ deleted: 0, kept: 2 })
    expect((await objects(repo.path, 'GET', loose)).status).toBe(200)
  })
})
