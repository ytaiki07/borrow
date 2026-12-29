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
    expect((await repo.send('ci', 'task', { task: 't' })).status).toBe(403)
  })

  test('an agent cannot act on the task of another agent', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    expect((await repo.integrate('a1', 't1', 1, { 'a.txt': 'b\n' })).body.status).toBe('integrated')
    expect((await repo.integrate('a2', 't1', 2, { 'a.txt': 'c\n' })).body.reason).toBe('task-owned-by-another-agent')
    expect((await repo.send('a2', 'task', { task: 't1' })).status).toBe(403)
    expect((await repo.send('a2', 'withdraw', { task: 't1', op: 'x' })).status).toBe(403)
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

describe('integrating by lines', () => {
  test('two changes to different lines of a file from the same version both go in, each spliced into the latest', async () => {
    const repo = await Repo.create({ 'a.txt': lines(10) })
    const base = await repo.version()
    expect((await repo.integrate('a1', 't1', base, { 'a.txt': lines(10).replace('line 2\n', 'two\n') })).body.status).toBe('integrated')
    expect((await repo.integrate('a2', 't2', base, { 'a.txt': lines(10).replace('line 8\n', 'eight\n') })).body.status).toBe('integrated')
    expect(await repo.file('a.txt')).toBe(lines(10).replace('line 2\n', 'two\n').replace('line 8\n', 'eight\n'))
  })

  test('a change to lines that another integration changed after its base is refused as stale-base, naming them', async () => {
    const repo = await Repo.create({ 'a.txt': lines(10) })
    const base = await repo.version()
    await repo.integrate('a1', 't1', base, { 'a.txt': lines(10).replace('line 3\n', 'three\n') })
    const r = await repo.integrate('a2', 't2', base, { 'a.txt': lines(10).replace('line 3\nline 4\n', 'x\ny\n') })
    expect(r.status).toBe(409)
    expect(r.body).toEqual({ status: 'rejected', reason: 'stale-base', detail: { pointer: 'main', path: 'a.txt', region: 'a.txt#L3-4' } })
    expect(await repo.file('a.txt')).toBe(lines(10).replace('line 3\n', 'three\n'))
  })

  test('two lines added at the same place both go in, the later after the earlier', async () => {
    const repo = await Repo.create({ 'a.txt': lines(3) })
    const base = await repo.version()
    await repo.integrate('a1', 't1', base, { 'a.txt': lines(3) + 'from 1\n' })
    expect((await repo.integrate('a2', 't2', base, { 'a.txt': lines(3) + 'from 2\n' })).body.status).toBe('integrated')
    expect(await repo.file('a.txt')).toBe(lines(3) + 'from 1\nfrom 2\n')
  })

  test('a change from an old version follows its lines when lines were added above them since', async () => {
    const repo = await Repo.create({ 'a.txt': lines(5) })
    const base = await repo.version()
    await repo.integrate('a1', 't1', base, { 'a.txt': 'top\n' + lines(5) })
    await repo.integrate('a1', 't1', base + 1, { 'a.txt': 'top\nmore\n' + lines(5) })
    expect((await repo.integrate('a2', 't2', base, { 'a.txt': lines(5).replace('line 4', 'four') })).body.status).toBe('integrated')
    expect(await repo.file('a.txt')).toBe('top\nmore\n' + lines(5).replace('line 4', 'four'))
  })
})

describe('integrating', () => {
  test('a task whose integration is waiting cannot queue a second one under another op', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n', 'b.txt': 'b\n' })
    const base = await repo.version()
    await repo.send('admin', 'freeze', { pointer: 'main' })
    expect((await repo.integrate('a1', 't1', base, { 'a.txt': 'A\n' }, 'main', 'op-1')).status).toBe(202)
    const second = await repo.integrate('a1', 't1', base, { 'b.txt': 'B\n' }, 'main', 'op-2')
    expect([second.status, second.body.reason]).toEqual([409, 'already-pending'])
    expect((await repo.integrate('a1', 't1', base, { 'a.txt': 'A\n' }, 'main', 'op-1')).status).toBe(202)
    expect((await repo.send('a1', 'task', { task: 't1' })).body.pending).toHaveLength(1)
  })

  test("an op another task already used is refused rather than answered with that task's outcome", async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n', 'b.txt': 'b\n' })
    const base = await repo.version()
    expect((await repo.integrate('a1', 't1', base, { 'a.txt': 'A\n' }, 'main', 'op-shared')).body.status).toBe('integrated')
    const r = await repo.integrate('a2', 't2', base, { 'b.txt': 'B\n' }, 'main', 'op-shared')
    expect([r.status, r.body.reason]).toEqual([409, 'op-in-use'])
    expect(await repo.file('b.txt')).toBe('b\n')
  })

  test('a commit message that is not a string, or is longer than 4096 characters, is refused', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    const base = await repo.version()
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

  test('a file added, deleted or not text goes in whole, refused as stale-path when someone changed it after the base', async () => {
    const bin = new Uint8Array([0, 1, 2, 3])
    const repo = await Repo.create({ 'a.txt': lines(3), 'b.bin': bin })
    const base = await repo.version()
    expect((await repo.integrate('a1', 't1', base, { 'new.txt': 'n\n' })).body.status).toBe('integrated')
    expect((await repo.integrate('a2', 't2', base, { 'new.txt': 'm\n' })).body).toEqual({ status: 'rejected', reason: 'stale-path', detail: { pointer: 'main', path: 'new.txt' } })
    expect((await repo.integrate('a1', 't1', base, { 'b.bin': new Uint8Array([0, 9]) as unknown as string })).body.status).toBe('integrated')
    expect((await repo.integrate('a2', 't2', base, { 'b.bin': new Uint8Array([0, 8]) as unknown as string })).body.reason).toBe('stale-path')
    expect((await repo.integrate('a2', 't2', base + 2, { 'a.txt': null })).body.status).toBe('integrated')
    expect((await repo.integrate('a1', 't1', base, { 'a.txt': lines(3).replace('line 1', 'one') })).body.reason).toBe('stale-path')
  })

  test('a change is refused when the same line changed on the pointer after the base', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    const base = await repo.version()
    await repo.integrate('a1', 't1', base, { 'a.txt': 'b\n' })
    expect((await repo.integrate('a1', 't1', base, { 'a.txt': 'c\n' })).body.reason).toBe('stale-base')
  })

  test('a change identical to the pointer is refused as empty', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    expect((await repo.integrate('a1', 't1', await repo.version(), { 'a.txt': 'a\n' })).body.reason).toBe('no-changes')
  })

  test('a failed required check rejects the integration', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    await repo.send('admin', 'condition', { pointer: 'main', check: 'ci' })
    const base = await repo.version()
    const q = await repo.integrate('a1', 't1', base, { 'a.txt': 'b\n' })
    expect(q.body.reason).toBe('checks')
    await repo.send('ci', 'check', { tree: q.body.trees.main, name: 'ci', passed: false })
    expect((await repo.send('a1', 'task', { task: 't1' })).body.pending).toEqual([])
    expect(await repo.file('a.txt')).toBe('a\n')
  })

  test('malformed integrations are refused before anything is checked', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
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

describe('messages', () => {
  test('a message on the connection that is not JSON, of an unknown type or for no task is refused', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    const s = await repo.connection('a1')
    expect(await s.request('not json')).toMatchObject({ status: 400, body: { reason: 'bad-message' } })
    expect(await s.request({ req: 'r1', type: 'dance', task: 't1' })).toMatchObject({ req: 'r1', status: 400, body: { reason: 'bad-message' } })
    expect(await s.request({ req: 'r2', type: 'task' })).toMatchObject({ status: 400, body: { reason: 'bad-task' } })
    expect(await s.request({ req: 'r3', type: 'task', task: 'nope' })).toMatchObject({ status: 404, body: { reason: 'no-such-task' } })
    for (const type of ['open', 'heartbeat', 'borrow', 'cancel', 'release'])
      expect(await s.request({ req: type, type, task: 't1' }), type).toMatchObject({ status: 400, body: { reason: 'bad-message' } })
  })

  test('a checker cannot use the connection to integrate', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    const s = await repo.connection('ci')
    expect(await s.request({ req: 'r1', type: 'integrate', task: 't1' })).toMatchObject({ status: 403 })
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
