import { describe, expect, test } from 'vitest'

import { lines, Repo, type Token } from '../test/client.ts'

describe('borrowing lines and integrating', () => {
  test('a task borrows lines, changes them and the pointer moves to a new version with the change', async () => {
    const repo = await Repo.create({ 'a.txt': lines(5) })
    const base = await repo.version()
    await repo.task('a1', 't1')
    expect((await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt#L2-3' }])).status).toBe(200)
    const r = await repo.integrate('a1', 't1', base, { 'a.txt': lines(5).replace('line 2', 'two').replace('line 3', 'three') })
    expect(r.status).toBe(200)
    expect(r.body).toEqual({ status: 'integrated', versions: { main: base + 1 } })
    expect(await repo.file('a.txt')).toBe('line 1\ntwo\nthree\nline 4\nline 5\n')
    expect((await repo.send('a1', 'task', { task: 't1' })).body.borrows).toEqual([])
    const v = (await repo.send('admin', 'version', { version: Number(base + 1) })).body
    expect([v.parent, v.task, v.agent]).toEqual([base, 't1', 'agent-1'])
  })

  test('two tasks change different lines of one file from the same base and both changes land', async () => {
    const repo = await Repo.create({ 'a.txt': lines(6) })
    const base = await repo.version()
    await repo.task('a1', 't1')
    await repo.task('a2', 't2')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt#L1-2' }])
    await repo.borrow('a2', 't2', [{ pointer: 'main', region: 'a.txt#L5-6' }])
    await repo.integrate('a1', 't1', base, { 'a.txt': `header\n${lines(6).replace('line 1\n', 'one\n')}` })
    const r = await repo.integrate('a2', 't2', base, { 'a.txt': lines(6).replace('line 6', 'six') })
    expect(r.body.status).toBe('integrated')
    expect(await repo.file('a.txt')).toBe('header\none\nline 2\nline 3\nline 4\nline 5\nsix\n')
  })

  test('the lines another task holds follow the file when lines are inserted above them', async () => {
    const repo = await Repo.create({ 'a.txt': lines(6) })
    const base = await repo.version()
    await repo.task('a1', 't1')
    await repo.task('a2', 't2')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt#L2-1' }])
    await repo.borrow('a2', 't2', [{ pointer: 'main', region: 'a.txt#L4-5' }])
    await repo.integrate('a1', 't1', base, { 'a.txt': lines(6).replace('line 1\n', 'line 1\nnew a\nnew b\n') })
    const held = (await repo.send('a2', 'task', { task: 't2' })).body.borrows
    expect(held).toEqual([{ pointer: 'main', kind: 'mut', region: 'a.txt#L6-7', base, stale: false }])
    expect((await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt#L4-5' }])).status).toBe(200)
  })

  test('a borrow answers the version it was granted on and the hash there of each path it takes', async () => {
    const repo = await Repo.create({ 'a.txt': lines(3), 'src/b.txt': 'b\n' })
    const base = await repo.version()
    await repo.task('a1', 't1')
    const r = await repo.borrow('a1', 't1', [
      { pointer: 'main', region: 'a.txt#L1-2' },
      { pointer: 'main', region: 'a.txt#L3-3' },
      { pointer: 'main', region: 'src' },
      { pointer: 'main', region: 'new.txt' },
    ])
    expect(r.body.at).toEqual({ main: { version: base, files: { 'a.txt': await repo.put(lines(3)), src: null, 'new.txt': null } } })
  })

  test('a task can borrow from an old base when the lines it wants did not change since', async () => {
    const repo = await Repo.create({ 'a.txt': lines(6) })
    const base = await repo.version()
    await repo.task('a1', 't1')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt#L1-1' }])
    await repo.integrate('a1', 't1', base, { 'a.txt': `zero\n${lines(6)}` })
    await repo.task('a2', 't2')
    const r = await repo.borrow('a2', 't2', [{ pointer: 'main', region: 'a.txt#L3-3', base }])
    expect(r.body.borrows).toEqual([{ pointer: 'main', kind: 'mut', region: 'a.txt#L4-4', base, stale: false }])
    const done = await repo.integrate('a2', 't2', base, { 'a.txt': lines(6).replace('line 3', 'three') })
    expect(done.body.status).toBe('integrated')
    expect(await repo.file('a.txt')).toBe(`zero\n${lines(6).replace('line 3', 'three')}`)
  })

  test('a whole-file borrow creates and deletes files, and a directory borrow covers what is inside it', async () => {
    const repo = await Repo.create({ 'old.txt': 'o\n', 'src/a.txt': 'a\n' })
    const base = await repo.version()
    await repo.task('a1', 't1')
    await repo.borrow('a1', 't1', [
      { pointer: 'main', region: 'old.txt' },
      { pointer: 'main', region: 'new.txt' },
      { pointer: 'main', region: 'src' },
    ])
    const r = await repo.integrate('a1', 't1', base, { 'old.txt': null, 'new.txt': 'n\n', 'src/b.txt': 'b\n' })
    expect(r.body.status).toBe('integrated')
    expect(Object.keys((await repo.send('admin', 'version', { version: r.body.versions.main })).body.files).sort()).toEqual([
      'new.txt',
      'src/a.txt',
      'src/b.txt',
    ])
  })

  test('a message sent with an integration is kept on the new version, and a version without one has none', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    const base = await repo.version()
    await repo.task('a1', 't1')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt' }])
    const changes = { 'a.txt': await repo.put('b\n') }
    const r = await repo.send('a1', 'integrate', { task: 't1', op: crypto.randomUUID(), pointer: 'main', base, changes, message: 'fix the greeting' })
    expect(r.body.status).toBe('integrated')
    expect((await repo.send('a1', 'version', { version: r.body.versions.main })).body.message).toBe('fix the greeting')
    expect((await repo.send('a1', 'version', { version: base })).body.message).toBeNull()
  })

  test('sending the same operation again returns the first answer without a second version', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    const base = await repo.version()
    await repo.task('a1', 't1')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt' }])
    const first = await repo.integrate('a1', 't1', base, { 'a.txt': 'b\n' }, 'main', 'op-1')
    const again = await repo.integrate('a1', 't1', base, { 'a.txt': 'b\n' }, 'main', 'op-1')
    expect(again.body).toEqual(first.body)
    expect(await repo.version()).toBe(base + 1)
  })
})

describe('shared borrows and notices', () => {
  test('a task that read a file hears when another task changes it, and can integrate after reading again', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n', 'b.txt': 'b\n' })
    const base = await repo.version()
    const a1 = await repo.connection('a1')
    await repo.task('a1', 't1')
    await repo.task('a2', 't2')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'b.txt' }], 'shared')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt' }])
    await repo.borrow('a2', 't2', [{ pointer: 'main', region: 'b.txt' }])
    await repo.integrate('a2', 't2', base, { 'b.txt': 'B\n' })
    expect(await a1.next((e) => e.event === 'changed')).toEqual({ event: 'changed', task: 't1', pointer: 'main', region: 'b.txt' })
    await repo.send('a1', 'release', { task: 't1', pointer: 'main' })
    const now = await repo.version()
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'b.txt', base: now }], 'shared')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt', base: now }])
    expect((await repo.integrate('a1', 't1', now, { 'a.txt': 'A\n' })).body.status).toBe('integrated')
  })
})

describe('an integration that borrows what it changes (`borrow: true`)', () => {
  const borrowing = (repo: Repo, token: Token, task: string, base: number, edits: Record<string, string | null>) =>
    repo.integrate(token, task, base, edits, 'main', crypto.randomUUID(), { borrow: true })

  test('goes in without a borrow beforehand, from an older base, and leaves nothing held', async () => {
    const repo = await Repo.create({ 'a.txt': lines(6), 'b.txt': 'b\n' })
    const base = await repo.version()
    await repo.task('a1', 't1')
    await repo.task('a2', 't2')
    expect((await borrowing(repo, 'a1', 't1', base, { 'a.txt': lines(6).replace('line 1', 'one') })).body.status).toBe('integrated')
    // Another line of the same file, a new file and a deleted one, from the version before.
    const r = await borrowing(repo, 'a2', 't2', base, { 'a.txt': lines(6).replace('line 5', 'five'), 'c.txt': 'c\n', 'b.txt': null })
    expect(r.body).toEqual({ status: 'integrated', versions: { main: base + 2 } })
    expect(await repo.file('a.txt')).toBe(lines(6).replace('line 1', 'one').replace('line 5', 'five'))
    expect(await repo.file('c.txt')).toBe('c\n')
    expect(await repo.file('b.txt')).toBeUndefined()
    expect((await repo.send('a2', 'task', { task: 't2' })).body.borrows).toEqual([])
  })

  test('is refused as busy when another task holds the lines, and as stale-base when they were rewritten', async () => {
    const repo = await Repo.create({ 'a.txt': lines(6) })
    const base = await repo.version()
    await repo.task('a1', 't1')
    await repo.task('a2', 't2')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt#L2-3' }])
    const busy = await borrowing(repo, 'a2', 't2', base, { 'a.txt': lines(6).replace('line 3', 'three') })
    expect([busy.status, busy.body.reason]).toEqual([409, 'busy'])
    expect(busy.body.detail.holders).toEqual([{ pointer: 'main', region: 'a.txt#L2-3', task: 't1', agent: 'agent-1', waiting: false }])
    expect(await repo.version()).toBe(base)
    await repo.integrate('a1', 't1', base, { 'a.txt': lines(6).replace('line 3', 'mine') })
    const stale = await borrowing(repo, 'a2', 't2', base, { 'a.txt': lines(6).replace('line 3', 'three') })
    expect([stale.status, stale.body.reason]).toEqual([409, 'stale-base'])
    expect((await repo.send('a2', 'task', { task: 't2' })).body.borrows).toEqual([])
  })

  test('waits its turn: lines an earlier wait asks for are busy', async () => {
    const repo = await Repo.create({ 'a.txt': lines(6) })
    const base = await repo.version()
    await repo.task('a1', 't1')
    await repo.task('a2', 't2')
    await repo.task('a2', 't3')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt#L1-2' }])
    const queued = await repo.send('a2', 'borrow', { task: 't2', targets: [{ pointer: 'main', region: 'a.txt#L2-4' }], wait: true })
    expect(queued.status).toBe(202)
    const r = await borrowing(repo, 'a2', 't3', base, { 'a.txt': lines(6).replace('line 4', 'four') })
    expect([r.status, r.body.reason]).toEqual([409, 'busy'])
    expect(r.body.detail.waiting.map((b: { task: string }) => b.task)).toEqual(['t2'])
  })

  test('a refused integration gives back only what it borrowed, and keeps what the task held before', async () => {
    const repo = await Repo.create({ 'api.txt': 'v1\n', 'use.txt': 'calls v1\n' })
    const base = await repo.version()
    await repo.task('a1', 't1')
    await repo.task('a2', 't2')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'api.txt' }], 'shared')
    await repo.borrow('a2', 't2', [{ pointer: 'main', region: 'api.txt' }])
    await repo.integrate('a2', 't2', base, { 'api.txt': 'v2\n' })
    const r = await borrowing(repo, 'a1', 't1', base, { 'use.txt': 'calls v1 more\n' })
    expect([r.status, r.body.status, r.body.reason]).toEqual([409, 'rejected', 'dependency-changed'])
    expect((await repo.send('a1', 'task', { task: 't1' })).body.borrows).toEqual([{ pointer: 'main', kind: 'shared', region: 'api.txt', base, stale: true }])
  })

  test('a resend with the same op answers the first outcome without borrowing again', async () => {
    const repo = await Repo.create({ 'a.txt': lines(3) })
    const base = await repo.version()
    await repo.task('a1', 't1')
    const op = crypto.randomUUID()
    const first = await repo.integrate('a1', 't1', base, { 'a.txt': lines(3).replace('line 2', 'two') }, 'main', op, { borrow: true })
    const again = await repo.integrate('a1', 't1', base, { 'a.txt': lines(3).replace('line 2', 'two') }, 'main', op, { borrow: true })
    expect(again.body).toEqual(first.body)
    expect(await repo.version()).toBe(base + 1)
  })
})
