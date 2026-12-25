import { env } from 'cloudflare:workers'
import { describe, expect, test } from 'vitest'

import { hashOf, lines, objects, Repo } from '../test/client.ts'

const stored = (repo: Repo, hash: string) => env.OBJECTS.head(`${repo.name}/${hash}`)

describe('storing contents', () => {
  test('a compressible file is stored gzipped and comes back byte for byte', async () => {
    const big = lines(2000, 'the same words again and again')
    const repo = await Repo.create({ 'big.txt': big })
    const hash = await hashOf(big)
    const head = await stored(repo, hash)
    expect(head!.customMetadata).toEqual({ encoding: 'gzip' })
    expect(head!.size).toBeLessThan(big.length / 10)
    expect(await repo.text(hash)).toBe(big)
  })

  test('a file that does not shrink is stored as it is', async () => {
    const noise = crypto.getRandomValues(new Uint8Array(4096))
    const repo = await Repo.create({ 'noise.bin': noise })
    const head = await stored(repo, await hashOf(noise))
    expect(head!.customMetadata).toEqual({})
    expect(head!.size).toBe(4096)
    const back = new Uint8Array(await (await objects(repo.path, 'GET', await hashOf(noise))).arrayBuffer())
    expect(back).toEqual(noise)
  })

  test('contents can be read back with a long-lived cache header, since a hash never changes its bytes', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    const res = await objects(repo.path, 'GET', await hashOf('a\n'))
    expect(res.headers.get('cache-control')).toBe('private, max-age=31536000, immutable')
  })
})

describe('collecting garbage', () => {
  test('contents nothing refers to are deleted, and contents of versions and waiting integrations are kept', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n', 'b.txt': 'b\n' })
    await repo.send('admin', 'condition', { pointer: 'main', check: 'ci' })
    await repo.task('a1', 't1')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt' }])
    const waiting = await repo.integrate('a1', 't1', 1, { 'a.txt': 'waiting\n' })
    expect(waiting.body.reason).toBe('checks')
    const loose = await repo.put('uploaded but never used\n')
    const r = await repo.send('admin', 'gc', { graceMs: 0 })
    expect(r.body).toMatchObject({ deleted: 1, kept: 3, trees: 0 })
    expect(await stored(repo, loose)).toBeNull()
    for (const text of ['a\n', 'b\n', 'waiting\n']) expect(await stored(repo, await hashOf(text))).not.toBeNull()
  })

  test('the tree and contents of an integration that failed its check are collected', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    await repo.send('admin', 'condition', { pointer: 'main', check: 'ci' })
    await repo.task('a1', 't1')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt' }])
    const q = await repo.integrate('a1', 't1', 1, { 'a.txt': 'broken\n' })
    await repo.send('ci', 'check', { tree: q.body.trees.main, name: 'ci', passed: false })
    const r = await repo.send('admin', 'gc', { graceMs: 0 })
    expect(r.body).toMatchObject({ deleted: 1, kept: 1, trees: 1 })
    expect((await repo.send('ci', 'tree', { hash: q.body.trees.main })).body.reason).toBe('no-such-tree')
    expect(await stored(repo, await hashOf('broken\n'))).toBeNull()
    expect(await repo.file('a.txt')).toBe('a\n')
  })

  test('destroying a repository deletes its contents too, and leaves other repositories alone', async () => {
    const a = await Repo.create({ 'a.txt': 'same\n' })
    const b = await Repo.create({ 'a.txt': 'same\n' })
    expect((await a.send('admin', 'destroy', { confirm: 'destroy' })).body).toEqual({ destroyed: true, objects: 1 })
    expect(await stored(a, await hashOf('same\n'))).toBeNull()
    expect(await b.file('a.txt')).toBe('same\n')
  })
})
