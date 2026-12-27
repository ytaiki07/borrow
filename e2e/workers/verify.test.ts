import { env } from 'cloudflare:workers'
import { describe, expect, test } from 'vitest'

import { hashOf, objects, Repo } from '../../test/client.ts'

// Removes an object from the bucket behind the server's back, as a lost or failed disk would.
const lose = (repo: Repo, hash: string) => env.OBJECTS.delete(`${repo.name}/${hash}`)

describe('verify', () => {
  test('finds nothing missing in a healthy repository, and only admins may ask', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n', 'b.txt': 'b\n' })
    const r = await repo.send('admin', 'verify', {})
    expect(r.status).toBe(200)
    expect(r.body).toEqual({ objects: 2, chunks: 0, missing: [] })
    expect((await repo.send('a1', 'verify', {})).status).toBe(403)
  })

  test('names a lost file, and a lost chunk with the large file it belongs to', async () => {
    const repo = new Repo()
    const [c1, c2] = [new Uint8Array(3000).fill(1), new Uint8Array(5000).fill(2)]
    const manifest = '\u0000borrow-chunks 2\n' + `${await hashOf(c1)} 3000\n${await hashOf(c2)} 5000\n`
    for (const c of [c1, c2, 'a\n']) expect((await objects(repo.path, 'PUT', await hashOf(c), c)).status).toBe(200)
    const whole = new Uint8Array(8000)
    whole.set(c1)
    whole.set(c2, 3000)
    const [a, big, chunk] = [await hashOf('a\n'), await hashOf(whole), await hashOf(c2)]
    expect((await objects(repo.path, 'PUT', big, manifest)).status).toBe(200)
    expect((await repo.send('admin', 'init', { pointer: 'main', files: { 'a.txt': a, 'big.bin': big } })).status).toBe(200)
    await lose(repo, a)
    await lose(repo, chunk)
    const r = await repo.send('admin', 'verify', {})
    expect(r.body).toEqual({ objects: 2, chunks: 2, missing: [{ hash: a, file: a }, { hash: chunk, file: big }] })
  })
})
