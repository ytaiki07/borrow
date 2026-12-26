import { cp, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'

import { closeAll, Repo } from '../../test/client.ts'
import { vmTarget } from '../../test/targets/vm.ts'
import { bun, start, tempDir, TOKENS, type Server } from '../../test/vm/server.ts'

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

const at = (s: Server, name: string) => new Repo(vmTarget(s.url, s.data), name)

// Each repository is a Durable Object, kept by workerd as one SQLite file.
async function repositoryFiles(data: string): Promise<string[]> {
  const d = join(data, 'borrow-Repo')
  return (await readdir(d)).filter((f) => f.endsWith('.sqlite') && f !== 'metadata.sqlite').map((f) => join(d, f))
}

describe('a server on a machine of its own', () => {
  test('versions, pointers, tasks and contents survive a restart', async () => {
    const data = await dir()
    const first = await server(data)
    const repo = await Repo.create({ 'a.txt': 'one\n' }, 'main', vmTarget(first.url, data))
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
    const repo = await Repo.create({ 'a.txt': 'a\n' }, 'main', vmTarget(first.url, data))
    await first.stop()
    const [file] = await repositoryFiles(data)
    const script = `const { Database } = require('bun:sqlite'); new Database(process.argv[1]).exec('ALTER TABLE versions DROP COLUMN message')`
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
    const repo = await Repo.create({ 'a.txt': 'a\n' }, 'main', vmTarget(first.url, data))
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

  test('the server ends by itself at SIGTERM once nothing is connected', async () => {
    const data = await dir()
    const s = await start(data)
    await Repo.create({ 'a.txt': 'a\n' }, 'main', vmTarget(s.url, data))
    closeAll()
    // workerd lets the connections that were open finish first, which takes a few seconds.
    const exit = await s.stop('SIGTERM', 18_000)
    expect([exit.code, exit.signal]).toEqual([0, null])
  })

  test('new tokens are taken at the next start', async () => {
    const data = await dir()
    const knock = async (s: Server, token: string) => (await fetch(`${s.url}/repos/x`, { headers: { authorization: `Bearer ${token}` } })).status
    const first = await server(data)
    expect(await knock(first, 'new-token')).toBe(401)
    await first.stop()
    const tokens = JSON.parse(TOKENS)
    tokens['new-token'] = { role: 'agent', name: 'agent-3' }
    delete tokens.a2
    const second = await server(data, { env: { TOKENS: JSON.stringify(tokens) } })
    expect(await knock(second, 'new-token')).toBe(426)
    expect(await knock(second, 'a2')).toBe(401)
  })
})

describe('backing up', () => {
  test('a copy of a stopped server’s data directory can be served as it is', async () => {
    const data = await dir()
    const live = await server(data)
    const repo = await Repo.create({ 'a.txt': 'one\n', 'b.txt': 'b\n' }, 'main', vmTarget(live.url, data))
    await repo.task('a1', 't1')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt' }])
    await repo.integrate('a1', 't1', 1, { 'a.txt': 'two\n' })
    await live.stop()
    const dest = join(await dir(), 'backup')
    await cp(data, dest, { recursive: true })

    const restored = await server(dest)
    const again = at(restored, repo.name)
    expect(await again.file('a.txt')).toBe('two\n')
    expect(await again.file('b.txt')).toBe('b\n')
  })
})
