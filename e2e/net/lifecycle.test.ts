import { readdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'

import { closeAll, Repo } from '../../test/client.ts'
import { netTarget } from '../../test/targets/net.ts'
import { bun, cli, start, tempDir, type Server } from '../../test/net/server.ts'

const cleanup: (() => Promise<unknown>)[] = []
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f()
})

async function server(data: string, opts: Parameters<typeof start>[1] = {}): Promise<Server> {
  const s = await start(data, opts)
  cleanup.push(() => s.stop())
  return s
}

async function dir() {
  const d = await tempDir()
  cleanup.push(() => d.remove())
  return d.path
}

const at = (s: Server, name: string) => new Repo(netTarget(s.url, s.data), name)

// Each repository is a Durable Object, kept by workerd as one SQLite file.
async function repositoryFiles(data: string): Promise<string[]> {
  const d = join(data, 'borrow-Repo')
  return (await readdir(d)).filter((f) => f.endsWith('.sqlite') && f !== 'metadata.sqlite').map((f) => join(d, f))
}

describe('a repository across restarts of its host', () => {
  test('versions, pointers, tasks and contents survive a restart', async () => {
    const data = await dir()
    const first = await server(data)
    const repo = await Repo.create({ 'a.txt': 'one\n' }, 'main', netTarget(first.url, data))
    await repo.send('admin', 'createPointer', { name: 'release', from: 'main' })
    await repo.task('a1', 't1')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt' }])
    expect((await repo.integrate('a1', 't1', 1, { 'a.txt': 'two\n' })).body.status).toBe('integrated')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt#L1-1' }])
    await first.stop()

    const second = await server(data)
    const again = at(second, repo.name)
    expect(await again.version()).toBe(2)
    expect(await again.file('a.txt')).toBe('two\n')
    expect(await again.version('release')).toBe(1)
    expect((await again.send('a1', 'task', { task: 't1' })).body.borrows).toHaveLength(1)
    expect(await repositoryFiles(data)).toHaveLength(1)
  })

  test('a repository stored before versions had messages opens, keeps its versions and takes messages from then on', async () => {
    const data = await dir()
    const first = await server(data)
    const repo = await Repo.create({ 'a.txt': 'a\n' }, 'main', netTarget(first.url, data))
    await first.stop()
    const [file] = await repositoryFiles(data)
    // As a repository stored then was: no message column, and no schema version.
    const script = `const { Database } = require('bun:sqlite'); const db = new Database(process.argv[1]); db.exec('ALTER TABLE versions DROP COLUMN message'); db.exec("DELETE FROM meta WHERE key = 'schema'")`
    const old = await bun(['-e', script, file!])
    expect([old.code, old.output]).toEqual([0, ''])

    const second = await server(data)
    const again = at(second, repo.name)
    expect((await again.send('a1', 'version', { version: 1 })).body.message).toBeNull()
    await again.task('a1', 't1')
    await again.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt' }])
    const changes = { 'a.txt': await again.put('b\n') }
    const r = await again.send('a1', 'integrate', { task: 't1', op: 'op-1', pointer: 'main', base: 1, changes, message: 'after the upgrade' })
    expect((await again.send('a1', 'version', { version: r.body.versions.main })).body.message).toBe('after the upgrade')
  })

  test('a timed freeze set before a restart still lifts itself afterwards, with nobody sending anything', async () => {
    const data = await dir()
    const first = await server(data)
    const repo = await Repo.create({ 'a.txt': 'a\n' }, 'main', netTarget(first.url, data))
    await repo.task('a1', 't1')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt' }])
    const until = new Date(Date.now() + 4000).toISOString()
    await repo.send('admin', 'freeze', { pointer: 'main', until })
    expect((await repo.integrate('a1', 't1', 1, { 'a.txt': 'b\n' }, 'main', 'op-1')).body.reason).toBe('frozen')
    await first.stop()

    const second = await server(data)
    const again = at(second, repo.name)
    const agent = await again.connection('a1')
    expect(await agent.next((e) => e.event === 'settled')).toMatchObject({ op: 'op-1', outcome: { status: 'integrated' } })
    expect(await again.version()).toBe(2)
  })
  test('borrow verify finds the contents a lost bucket no longer has, and --repair sends them back from a working copy', async () => {
    const data = await dir()
    const first = await server(data)
    const repo = await Repo.create({ 'a.txt': 'kept here\n' }, 'main', netTarget(first.url, data))
    const home = await dir()
    const who = { BORROW_NAME: 'admin-1' }
    expect((await cli(home, ['clone', `${first.url}${repo.path}`, 'wc'], who)).code).toBe(0)
    await first.stop()
    // The bucket loses everything; the repository's database still names the file.
    await rm(join(data, 'r2', 'objects'), { recursive: true, force: true })
    await rm(join(data, 'r2', 'blobs'), { recursive: true, force: true })

    const second = await server(data)
    const wc = join(home, 'wc')
    expect((await cli(wc, ['remote', 'set-url', `${second.url}${repo.path}`], who)).code).toBe(0)
    const found = await cli(wc, ['verify'], who)
    expect(found.code).toBe(1)
    expect(found.output).toContain('1 missing from the server')
    const repaired = await cli(wc, ['verify', '--repair'], who)
    expect(repaired.code, repaired.output).toBe(0)
    expect(repaired.output).toContain('nothing is missing now')
    expect((await cli(home, ['clone', `${second.url}${repo.path}`, 'again'], who)).code).toBe(0)
    expect(await readFile(join(home, 'again', 'a.txt'), 'utf8')).toBe('kept here\n')
  })
})
