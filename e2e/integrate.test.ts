import { describe, expect, test } from 'vitest'

import { lines, Repo } from '../test/client.ts'

describe('integrating', () => {
  test('a task changes lines and the pointer moves to a new version with the change', async () => {
    const repo = await Repo.create({ 'a.txt': lines(5) })
    const base = await repo.version()
    const r = await repo.integrate('a1', 't1', base, { 'a.txt': lines(5).replace('line 2', 'two').replace('line 3', 'three') })
    expect(r.status).toBe(200)
    expect(r.body).toEqual({ status: 'integrated', versions: { main: base + 1 } })
    expect(await repo.file('a.txt')).toBe('line 1\ntwo\nthree\nline 4\nline 5\n')
    expect((await repo.send('a1', 'task', { task: 't1' })).body).toEqual({ task: 't1', agent: 'agent-1', pending: [], watches: [] })
    const v = (await repo.send('admin', 'version', { version: Number(base + 1) })).body
    expect([v.parent, v.task, v.agent]).toEqual([base, 't1', 'agent-1'])
  })

  test('two tasks change different lines of one file from the same base and both changes land', async () => {
    const repo = await Repo.create({ 'a.txt': lines(6) })
    const base = await repo.version()
    await repo.integrate('a1', 't1', base, { 'a.txt': `header\n${lines(6).replace('line 1\n', 'one\n')}` })
    const r = await repo.integrate('a2', 't2', base, { 'a.txt': lines(6).replace('line 6', 'six') })
    expect(r.body.status).toBe('integrated')
    expect(await repo.file('a.txt')).toBe('header\none\nline 2\nline 3\nline 4\nline 5\nsix\n')
  })

  test('a change from an old base goes in when the lines it changed did not change since, wherever they moved', async () => {
    const repo = await Repo.create({ 'a.txt': lines(6) })
    const base = await repo.version()
    await repo.integrate('a1', 't1', base, { 'a.txt': `zero\n${lines(6)}` })
    const done = await repo.integrate('a2', 't2', base, { 'a.txt': lines(6).replace('line 3', 'three') })
    expect(done.body.status).toBe('integrated')
    expect(await repo.file('a.txt')).toBe(`zero\n${lines(6).replace('line 3', 'three')}`)
  })

  test('a change to lines rewritten since its base is refused as stale-base, and nothing goes in', async () => {
    const repo = await Repo.create({ 'a.txt': lines(6), 'b.txt': 'b\n' })
    const base = await repo.version()
    await repo.integrate('a1', 't1', base, { 'a.txt': lines(6).replace('line 3', 'mine') })
    const stale = await repo.integrate('a2', 't2', base, { 'a.txt': lines(6).replace('line 3', 'three'), 'b.txt': 'B\n' })
    expect([stale.status, stale.body.reason]).toEqual([409, 'stale-base'])
    expect(await repo.version()).toBe(base + 1)
    expect(await repo.file('b.txt')).toBe('b\n')
  })

  test('files are created, deleted and changed under a directory in one integration', async () => {
    const repo = await Repo.create({ 'old.txt': 'o\n', 'src/a.txt': 'a\n' })
    const base = await repo.version()
    const r = await repo.integrate('a1', 't1', base, { 'old.txt': null, 'new.txt': 'n\n', 'src/b.txt': 'b\n' })
    expect(r.body.status).toBe('integrated')
    expect(Object.keys((await repo.send('admin', 'version', { version: r.body.versions.main })).body.files).sort()).toEqual([
      'new.txt',
      'src/a.txt',
      'src/b.txt',
    ])
  })

  test('a binary file goes in whole: the first change from a version lands, the second is refused as stale-path', async () => {
    const repo = await Repo.create({ 'img.png': new Uint8Array([137, 80, 78, 71, 0, 1]) })
    const base = await repo.version()
    const mine = new Uint8Array([137, 80, 78, 71, 0, 2]) as unknown as string
    const theirs = new Uint8Array([137, 80, 78, 71, 0, 3]) as unknown as string
    expect((await repo.integrate('a1', 't1', base, { 'img.png': mine })).body.status).toBe('integrated')
    const r = await repo.integrate('a2', 't2', base, { 'img.png': theirs })
    expect(r.body).toEqual({ status: 'rejected', reason: 'stale-path', detail: { pointer: 'main', path: 'img.png' } })
    expect((await repo.integrate('a2', 't2', base + 1, { 'img.png': theirs })).body.status).toBe('integrated')
  })

  test('a message sent with an integration is kept on the new version, and a version without one has none', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    const base = await repo.version()
    const changes = { 'a.txt': await repo.put('b\n') }
    const r = await repo.send('a1', 'integrate', { task: 't1', op: crypto.randomUUID(), pointer: 'main', base, changes, message: 'fix the greeting' })
    expect(r.body.status).toBe('integrated')
    expect((await repo.send('a1', 'version', { version: r.body.versions.main })).body.message).toBe('fix the greeting')
    expect((await repo.send('a1', 'version', { version: base })).body.message).toBeNull()
  })

  test('sending the same operation again returns the first answer without a second version', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    const base = await repo.version()
    const first = await repo.integrate('a1', 't1', base, { 'a.txt': 'b\n' }, 'main', 'op-1')
    const again = await repo.integrate('a1', 't1', base, { 'a.txt': 'b\n' }, 'main', 'op-1')
    expect(again.body).toEqual(first.body)
    expect(await repo.version()).toBe(base + 1)
  })

  test('a refused integration can be sent again with another op once the agent has read the change', async () => {
    const repo = await Repo.create({ 'a.txt': lines(3) })
    const base = await repo.version()
    await repo.integrate('a1', 't1', base, { 'a.txt': lines(3).replace('line 2', 'two') })
    expect((await repo.integrate('a2', 't2', base, { 'a.txt': lines(3).replace('line 2', 'TWO') })).body.reason).toBe('stale-base')
    const again = await repo.integrate('a2', 't2', base + 1, { 'a.txt': lines(3).replace('line 2', 'two, then TWO') })
    expect(again.body.status).toBe('integrated')
  })
})
