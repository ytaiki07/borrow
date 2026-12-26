import { env } from 'cloudflare:workers'
import { describe, expect, test } from 'vitest'

import { hashOf, lines, objects, Repo } from './client.ts'

// Contents stored by the server before it was Blood were gzipped by the runtime's
// CompressionStream; they stay readable, and can still be borrowed by lines and changed.
describe('contents stored before', () => {
  test('a file gzipped by CompressionStream reads back, borrows by lines and integrates', async () => {
    const text = lines(300, 'kept from before')
    const data = new TextEncoder().encode(text)
    const hash = await hashOf(data)
    const repo = new Repo()
    const packed = new Uint8Array(await new Response(new Blob([data]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer())
    await env.OBJECTS.put(`${repo.name}/${hash}`, packed, { customMetadata: { encoding: 'gzip' } })
    expect((await repo.send('admin', 'init', { pointer: 'main', files: { 'a.txt': hash } })).status).toBe(200)
    expect(await (await objects(repo.path, 'GET', hash)).text()).toBe(text)
    await repo.task('a1', 't1')
    expect((await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt#L2-3' }])).status).toBe(200)
    const changed = text.replace('kept from before 2\n', 'changed 2\n')
    expect((await repo.integrate('a1', 't1', 1, { 'a.txt': changed })).body.status).toBe('integrated')
    expect(await repo.file('a.txt')).toBe(changed)
  })
})
