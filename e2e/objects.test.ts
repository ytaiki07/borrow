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

// A manifest lists a large file's chunks and is kept under the hash of the file they join into.
const MAGIC = '\u0000borrow-chunks 2\n'
const manifest = async (...chunks: Uint8Array[]) => MAGIC + (await Promise.all(chunks.map(async (c) => `${await hashOf(c)} ${c.length}\n`))).join('')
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
    const file = await hashOf(joined(a, b))
    const early = await objects(repo.path, 'PUT', file, m)
    expect([early.status, ((await early.json()) as { reason: string }).reason]).toEqual([409, 'missing-chunk'])
    for (const c of [a, b]) expect((await objects(repo.path, 'PUT', await hashOf(c), c)).status).toBe(200)
    expect((await objects(repo.path, 'HEAD', await hashOf(a))).status).toBe(200)
    expect((await objects(repo.path, 'HEAD', await hashOf('nothing'))).status).toBe(404)
    expect((await objects(repo.path, 'PUT', file, m)).status).toBe(200)
    expect((await stored(repo, file))!.encoding).toBe('manifest')
    expect(await (await objects(repo.path, 'GET', file)).text()).toBe(m)
  })

  test('a manifest is kept under the hash of the whole file, never its own, and never over another object', async () => {
    const repo = new Repo()
    const [a, b] = [bytes(3000, 7), bytes(5000, 8)]
    for (const c of [a, b]) await objects(repo.path, 'PUT', await hashOf(c), c)
    const m = await manifest(a, b)
    const own = await objects(repo.path, 'PUT', await hashOf(m), m)
    expect([own.status, ((await own.json()) as { reason: string }).reason]).toEqual([400, 'hash-mismatch'])
    // The server cannot join the chunks to check the name, so the first object stored keeps it.
    expect((await objects(repo.path, 'PUT', await hashOf(a), m)).status).toBe(200)
    expect(new Uint8Array(await (await objects(repo.path, 'GET', await hashOf(a))).arrayBuffer())).toEqual(a)
    const file = await hashOf(joined(a, b))
    expect((await objects(repo.path, 'PUT', file, m)).status).toBe(200)
    expect((await repo.send('admin', 'init', { pointer: 'main', files: { 'big.bin': file } })).status).toBe(200)
    expect((await repo.send('admin', 'gc', { graceMs: 0 })).body).toMatchObject({ deleted: 0, kept: 3 })
  })

  test('a manifest whose chunks do not join into its name is refused, alone or in a batch, and stores nothing', async () => {
    const repo = new Repo()
    const [a, b] = [bytes(3000, 11), bytes(5000, 12)]
    for (const c of [a, b]) await objects(repo.path, 'PUT', await hashOf(c), c)
    const m = await manifest(a, b)
    // Named after the chunks the other way round: the same chunks, but not this file.
    const other = await hashOf(joined(b, a))
    const r = await objects(repo.path, 'PUT', other, m)
    expect([r.status, ((await r.json()) as { reason: string }).reason]).toEqual([400, 'manifest-mismatch'])
    expect((await objects(repo.path, 'HEAD', other)).status).toBe(404)
    // A manifest that gives a chunk the wrong size is refused too, even when the bytes join right.
    const lying = `${MAGIC}${await hashOf(a)} ${a.length + 1}\n${await hashOf(b)} ${b.length - 1}\n`
    const sized = await objects(repo.path, 'PUT', await hashOf(joined(a, b)), lying)
    expect([sized.status, ((await sized.json()) as { reason: string }).reason]).toEqual([400, 'manifest-mismatch'])
    // In a batch with its chunks.
    const [c, d] = [bytes(4000, 13), bytes(4000, 14)]
    const enc = new TextEncoder()
    const wrong = await hashOf(joined(d, c))
    const parts: Uint8Array[] = []
    for (const [h, body] of [[await hashOf(c), c], [await hashOf(d), d], [wrong, enc.encode(await manifest(c, d))]] as const) parts.push(enc.encode(`${h} ${body.length}\n`), body)
    const batch = await repo.target.request(`${repo.path}/objects/put`, { method: 'POST', body: joined(...parts) })
    expect([batch.status, ((await batch.json()) as { reason: string }).reason]).toEqual([400, 'manifest-mismatch'])
    expect((await objects(repo.path, 'HEAD', wrong)).status).toBe(404)
    // The right name is taken.
    expect((await objects(repo.path, 'PUT', await hashOf(joined(a, b)), m)).status).toBe(200)
  })

  test('a manifest that does not list chunks properly, or lists one larger than 256 KiB, is refused', async () => {
    const repo = new Repo()
    const a = bytes(100, 3)
    await objects(repo.path, 'PUT', await hashOf(a), a)
    for (const bad of [MAGIC, `${MAGIC}zz 1\n`, `${MAGIC}é\n`, `${MAGIC}${await hashOf(a)} 100`, `${MAGIC}${await hashOf(a)} 0\n`, `${MAGIC}${await hashOf(a)} ${256 * 1024 + 1}\n`]) {
      const r = await objects(repo.path, 'PUT', await hashOf(a + 'x'), bad)
      expect([r.status, ((await r.json()) as { reason: string }).reason], JSON.stringify(bad)).toEqual([400, 'bad-manifest'])
    }
  })

  test('gc keeps the chunks of a manifest that a version names, and collects those of one nobody uses', async () => {
    const repo = new Repo()
    const [a, b, c, d] = [bytes(2000, 4), bytes(2000, 5), bytes(2000, 6), bytes(2000, 9)]
    for (const x of [a, b, c, d]) await objects(repo.path, 'PUT', await hashOf(x), x)
    const [used, unused] = [await hashOf(joined(a, b)), await hashOf(joined(c, d))]
    await objects(repo.path, 'PUT', used, await manifest(a, b))
    await objects(repo.path, 'PUT', unused, await manifest(c, d))
    expect((await repo.send('admin', 'init', { pointer: 'main', files: { 'big.bin': used } })).status).toBe(200)
    const r = await repo.send('admin', 'gc', { graceMs: 0 })
    expect(r.body).toMatchObject({ deleted: 3, kept: 3 })
    for (const kept of [used, await hashOf(a), await hashOf(b)]) expect(await stored(repo, kept)).not.toBeNull()
    for (const gone of [unused, await hashOf(c), await hashOf(d)]) expect(await stored(repo, gone)).toBeNull()
  })
})

describe('batches of objects', () => {
  const post = (repo: Repo, op: string, body: string | Uint8Array) => target.request(`${repo.path}/objects/${op}`, { method: 'POST', body })
  const frame = async (...objs: (string | Uint8Array)[]) => {
    const parts: Uint8Array[] = []
    for (const o of objs) {
      const b = typeof o === 'string' ? new TextEncoder().encode(o) : o
      parts.push(new TextEncoder().encode(`${await hashOf(b)} ${b.length}\n`), b)
    }
    return joined(...parts)
  }
  const named = async (hash: string, body: Uint8Array | string) => {
    const b = typeof body === 'string' ? new TextEncoder().encode(body) : body
    return joined(new TextEncoder().encode(`${hash} ${b.length}\n`), b)
  }
  const unframe = (data: Uint8Array) => {
    const out: [string, string][] = []
    let at = 0
    while (at < data.length) {
      const nl = data.indexOf(10, at)
      const [hash, size] = new TextDecoder().decode(data.subarray(at, nl)).split(' ')
      out.push([hash!, new TextDecoder().decode(data.subarray(nl + 1, nl + 1 + Number(size)))])
      at = nl + 1 + Number(size)
    }
    return out
  }

  test('have answers which of many hashes are missing, in one request', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    const [a, b] = [await hashOf('a\n'), await hashOf('b\n')]
    const r = await post(repo, 'have', `${a}\n${b}\n`)
    expect(r.status).toBe(200)
    expect(await r.json()).toEqual({ missing: [b] })
    expect((await post(repo, 'have', 'not a hash\n')).status).toBe(400)
  })

  test('put stores many objects at once, and stores none when one is wrong', async () => {
    const repo = new Repo()
    const r = await post(repo, 'put', await frame('one\n', 'two\n'))
    expect([r.status, await r.json()]).toEqual([200, { stored: 2 }])
    expect(await repo.text(await hashOf('two\n'))).toBe('two\n')
    const bad = joined(await frame('three\n'), await named(await hashOf('x'), 'four\n'))
    const refused = await post(repo, 'put', bad)
    expect(refused.status).toBe(400)
    expect((await objects(repo.path, 'HEAD', await hashOf('three\n'))).status).toBe(404)
    expect((await post(repo, 'put', 'garbage')).status).toBe(400)
  })

  test('a manifest may come in the same batch as its chunks', async () => {
    const repo = new Repo()
    const [a, b] = [bytes(3000, 11), bytes(4000, 12)]
    const file = await hashOf(joined(a, b))
    const alone = await post(repo, 'put', await named(file, await manifest(a, b)))
    expect([alone.status, ((await alone.json()) as { reason: string }).reason]).toEqual([409, 'missing-chunk'])
    const r = await post(repo, 'put', joined(await frame(a, b), await named(file, await manifest(a, b))))
    expect(r.status).toBe(200)
    expect((await stored(repo, file))!.encoding).toBe('manifest')
  })

  test('get answers many objects, leaves out what it lacks, and stops before too many bytes', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n', 'b.txt': 'b\n' })
    const [a, b, none] = [await hashOf('a\n'), await hashOf('b\n'), await hashOf('none')]
    const r = await post(repo, 'get', `${a}\n${none}\n${b}\n`)
    expect(r.status).toBe(200)
    expect(unframe(new Uint8Array(await r.arrayBuffer()))).toEqual([[a, 'a\n'], [b, 'b\n']])
    // MAX_OBJECT_BYTES is 8 MiB: two 5 MiB objects come one at a time.
    const big = [bytes(5 << 20, 1), bytes(5 << 20, 2)]
    await post(repo, 'put', await frame(big[0]!))
    await post(repo, 'put', await frame(big[1]!))
    const [h0, h1] = [await hashOf(big[0]!), await hashOf(big[1]!)]
    const first = unframe(new Uint8Array(await (await post(repo, 'get', `${h0}\n${h1}\n`)).arrayBuffer()))
    expect(first.map(([h]) => h)).toEqual([h0])
  })
})

describe('files kept as deltas', () => {
  const enc = new TextEncoder()
  // Copies the first `keep` bytes of the base, then inserts `tail`.
  const delta = (base: string, keep: number, tail: string, baseHash: string) => `\u0000borrow-delta 1\n${baseHash} 1\nC 0 ${keep}\nI ${enc.encode(tail).length}\n${tail}`
  const text = (n: number) => Array.from({ length: n }, (_, i) => `line ${i} of a file that is long enough\n`).join('')

  test('a delta is kept under the hash of the file it rebuilds, and read back as that file', async () => {
    const repo = new Repo()
    const base = text(100)
    const b = await repo.put(base)
    const next = base.slice(0, 2000) + 'changed\n'
    const file = await hashOf(next)
    const d = delta(base, 2000, 'changed\n', b)
    expect((await objects(repo.path, 'PUT', file, d)).status).toBe(200)
    expect((await stored(repo, file))!.encoding).toBe('delta')
    expect(await repo.text(file)).toBe(next)
    // Not under its own hash, not under a name it does not rebuild, and not without its base.
    for (const [name, body, want] of [
      [await hashOf(d), d, [400, 'hash-mismatch']],
      [await hashOf('other'), d, [400, 'hash-mismatch']],
      [await hashOf(next + 'x'), delta(base, 2000, 'changed\nx', '0'.repeat(64)), [409, 'missing-base']],
      [await hashOf('y'), `\u0000borrow-delta 1\n${b} 1\nC 0 999999\n`, [400, 'bad-delta']],
    ] as const) {
      const r = await objects(repo.path, 'PUT', name, body)
      expect([r.status, ((await r.json()) as { reason: string }).reason], body.slice(0, 40)).toEqual(want)
    }
  })

  test('a chain longer than 16 deltas is cut by keeping a file whole', async () => {
    const repo = new Repo()
    let prev = text(50)
    let prevHash = await repo.put(prev)
    const encodings: string[] = []
    for (let i = 0; i < 18; i++) {
      const next = prev + `added ${i}\n`
      const h = await hashOf(next)
      expect((await objects(repo.path, 'PUT', h, delta(prev, enc.encode(prev).length, `added ${i}\n`, prevHash))).status).toBe(200)
      encodings.push((await stored(repo, h))!.encoding ?? '')
      expect(await repo.text(h)).toBe(next)
      ;[prev, prevHash] = [next, h]
    }
    expect(encodings.slice(0, 16).every((e) => e === 'delta')).toBe(true)
    expect(encodings[16]).not.toBe('delta')
    expect(encodings[17]).toBe('delta')
  })

  test('gc keeps the bases of a delta a version names, and verify names a lost base with its file', async () => {
    const repo = new Repo()
    const base = text(80)
    const b = await repo.put(base)
    const next = base.slice(0, 1000) + 'end\n'
    const file = await hashOf(next)
    await objects(repo.path, 'PUT', file, delta(base, 1000, 'end\n', b))
    expect((await repo.send('admin', 'init', { pointer: 'main', files: { 'a.txt': file } })).status).toBe(200)
    const r = await repo.send('admin', 'gc', { graceMs: 0 })
    expect(r.body).toMatchObject({ deleted: 0, kept: 2 })
    expect(await repo.file('a.txt')).toBe(next)
    expect((await repo.send('admin', 'verify', {})).body.missing).toEqual([])
  })

  test('a batch may carry deltas, rebuilt from bases the server has', async () => {
    const repo = new Repo()
    const base = text(60)
    const b = await repo.put(base)
    const next = base.slice(0, 500) + 'batch\n'
    const file = await hashOf(next)
    const d = enc.encode(delta(base, 500, 'batch\n', b))
    const body = new Uint8Array([...enc.encode(`${file} ${d.length}\n`), ...d])
    const res = await target.request(`${repo.path}/objects/put`, { method: 'POST', body })
    expect(res.status).toBe(200)
    expect(await repo.text(file)).toBe(next)
  })
})
