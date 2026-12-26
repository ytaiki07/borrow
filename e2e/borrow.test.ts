import { describe, expect, test } from 'vitest'

import { lines, Repo } from '../test/client.ts'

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
