import { target } from '#target'
import { describe, expect, test } from 'vitest'

import { hashOf, lines, objects, Repo } from '../test/client.ts'

const stored = (repo: Repo, hash: string) => target.stored(repo.name, hash)

describe('storing contents', () => {
  test('a compressible file is stored gzipped and comes back byte for byte', async () => {
    const big = lines(2000, 'the same words again and again')
    const repo = await Repo.create({ 'big.txt': big })
    const hash = await hashOf(big)
    const head = await stored(repo, hash)
    expect(head!.encoding).toBe('gzip')
    expect(head!.size).toBeLessThan(big.length / 10)
    expect(await repo.text(hash)).toBe(big)
  })

  test('a file that does not shrink is stored as it is', async () => {
    const noise = crypto.getRandomValues(new Uint8Array(4096))
    const repo = await Repo.create({ 'noise.bin': noise })
    const head = await stored(repo, await hashOf(noise))
    expect(head!.encoding).toBeNull()
    expect(head!.size).toBe(4096)
    const back = new Uint8Array(await (await objects(repo.path, 'GET', await hashOf(noise))).arrayBuffer())
    expect(back).toEqual(noise)
  })

  test('a tree is named as before: SHA-256 of its [path, hash] pairs, sorted as JavaScript sorts strings, written as JSON', async () => {
    // U+FFFF sorts after the emoji in UTF-16 (JavaScript) but before it in UTF-8; quotes, a tab and
    // non-ASCII text must be escaped exactly as JSON.stringify does.
    const files = { 'b.txt': 'b\n', 'a.txt': 'a\n', 'dir/é.txt': 'e\n', '😀.txt': 'x\n', '\uffff.txt': 'y\n', 'q"\\\t.txt': 'q\n', '10': 'ten\n', '9': 'nine\n' }
    const repo = await Repo.create(files)
    const hashes = Object.fromEntries(await Promise.all(Object.entries(files).map(async ([p, data]) => [p, await hashOf(data)] as const)))
    const pairs = Object.entries(hashes).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    const version = (await repo.send('admin', 'version', { version: 1 })).body
    expect(version.tree).toBe(await hashOf(JSON.stringify(pairs)))
    expect(version.files).toEqual(hashes)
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

// Manifests made before 1.0 (version 1, kept under their own hash) and since (version 2, kept
// under the hash of the file they join into).
const MAGIC = '\u0000borrow-chunks 1\n'
const MAGIC2 = '\u0000borrow-chunks 2\n'
const listing = async (chunks: Uint8Array[]) => (await Promise.all(chunks.map(async (c) => `${await hashOf(c)} ${c.length}\n`))).join('')
const manifest = async (...chunks: Uint8Array[]) => MAGIC + (await listing(chunks))
const manifest2 = async (...chunks: Uint8Array[]) => MAGIC2 + (await listing(chunks))
const joined = (...chunks: Uint8Array[]) => {
  const all = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0))
  let at = 0
  for (const c of chunks) {
    all.set(c, at)
    at += c.length
  }
  return all
}
const bytes = (n: number, seed: number) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + seed * 7 + (i >> 3)) & 255)

describe('large files as chunks', () => {
  test('a manifest is taken only once all its chunks are there, and HEAD says what is stored', async () => {
    const repo = new Repo()
    const [a, b] = [bytes(3000, 1), bytes(5000, 2)]
    const m = await manifest(a, b)
    const mh = await hashOf(m)
    const early = await objects(repo.path, 'PUT', mh, m)
    expect([early.status, ((await early.json()) as { reason: string }).reason]).toEqual([409, 'missing-chunk'])
    for (const c of [a, b]) expect((await objects(repo.path, 'PUT', await hashOf(c), c)).status).toBe(200)
    expect((await objects(repo.path, 'HEAD', await hashOf(a))).status).toBe(200)
    expect((await objects(repo.path, 'HEAD', await hashOf('nothing'))).status).toBe(404)
    expect((await objects(repo.path, 'PUT', mh, m)).status).toBe(200)
    expect((await stored(repo, mh))!.encoding).toBe('manifest')
    expect(await (await objects(repo.path, 'GET', mh)).text()).toBe(m)
  })

  test('a version 2 manifest is kept under the hash of the whole file, and only there', async () => {
    const repo = new Repo()
    const [a, b] = [bytes(3000, 7), bytes(5000, 8)]
    for (const c of [a, b]) await objects(repo.path, 'PUT', await hashOf(c), c)
    const m = await manifest2(a, b)
    const file = await hashOf(joined(a, b))
    // Not under its own hash, and never over an object already stored under another name: the
    // server cannot join the chunks to check the name, so the first object stored keeps it.
    const own = await objects(repo.path, 'PUT', await hashOf(m), m)
    expect([own.status, ((await own.json()) as { reason: string }).reason]).toEqual([400, 'hash-mismatch'])
    expect((await objects(repo.path, 'PUT', await hashOf(a), m)).status).toBe(200)
    expect(new Uint8Array(await (await objects(repo.path, 'GET', await hashOf(a))).arrayBuffer())).toEqual(a)
    // A version 1 manifest still goes only under its own hash.
    const old = await manifest(a, b)
    const r = await objects(repo.path, 'PUT', file, old)
    expect([r.status, ((await r.json()) as { reason: string }).reason]).toEqual([400, 'hash-mismatch'])
    expect((await objects(repo.path, 'PUT', file, m)).status).toBe(200)
    expect((await stored(repo, file))!.encoding).toBe('manifest')
    expect(await (await objects(repo.path, 'GET', file)).text()).toBe(m)
    expect((await repo.send('admin', 'init', { pointer: 'main', files: { 'big.bin': file } })).status).toBe(200)
    expect((await repo.send('admin', 'gc', { graceMs: 0 })).body).toMatchObject({ deleted: 0, kept: 3 })
  })

  test('a manifest that does not list chunks properly, or lists one larger than 4 MiB, is refused', async () => {
    const repo = new Repo()
    const a = bytes(100, 3)
    await objects(repo.path, 'PUT', await hashOf(a), a)
    for (const bad of [MAGIC, `${MAGIC}zz 1\n`, `${MAGIC}é\n`, `${MAGIC}${await hashOf(a)} 100`, `${MAGIC}${await hashOf(a)} 0\n`, `${MAGIC}${await hashOf(a)} ${4 * 1024 * 1024 + 1}\n`]) {
      const r = await objects(repo.path, 'PUT', await hashOf(bad), bad)
      expect([r.status, ((await r.json()) as { reason: string }).reason], JSON.stringify(bad)).toEqual([400, 'bad-manifest'])
    }
  })

  test('gc keeps the chunks of a manifest that a version names, and collects those of one nobody uses', async () => {
    const repo = new Repo()
    const [a, b, loose] = [bytes(2000, 4), bytes(2000, 5), bytes(2000, 6)]
    for (const c of [a, b, loose]) await objects(repo.path, 'PUT', await hashOf(c), c)
    const used = await manifest(a, b)
    const unused = await manifest(loose)
    for (const m of [used, unused]) await objects(repo.path, 'PUT', await hashOf(m), m)
    expect((await repo.send('admin', 'init', { pointer: 'main', files: { 'big.bin': await hashOf(used) } })).status).toBe(200)
    const r = await repo.send('admin', 'gc', { graceMs: 0 })
    expect(r.body).toMatchObject({ deleted: 2, kept: 3 })
    for (const kept of [used, a, b]) expect(await stored(repo, await hashOf(kept))).not.toBeNull()
    for (const gone of [unused, loose]) expect(await stored(repo, await hashOf(gone))).toBeNull()
  })
})
