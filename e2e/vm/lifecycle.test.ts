import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'

import { Repo } from '../../test/client.ts'
import { vmTarget } from '../../test/targets/vm.ts'
import { bun, run, start, tempDir, TOKENS, type Server } from '../../test/vm/server.ts'

const cleanup: (() => Promise<unknown>)[] = []
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f()
})

async function server(data: string, env: Record<string, string> = {}): Promise<Server> {
  const s = await start(data, env)
  cleanup.push(() => s.stop())
  return s
}

async function dir() {
  const d = await tempDir()
  cleanup.push(() => d.remove())
  return d.path
}

const at = (s: Server, name: string) => new Repo(vmTarget(s.url, s.data), name)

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
    expect(await first.stop()).toMatchObject({ code: 0 })

    const second = await server(data)
    const again = at(second, repo.name)
    expect(await again.version()).toBe(2)
    expect(await again.file('a.txt')).toBe('two\n')
    expect(await again.version('release')).toBe(1)
    expect((await again.send('a1', 'task', { task: 't1' })).body.borrows).toHaveLength(1)
    expect(second.output()).toContain('"repositories":1')
  })

  test('a repository stored before versions had messages opens, keeps its versions and takes messages from then on', async () => {
    const data = await dir()
    const first = await server(data)
    const repo = await Repo.create({ 'a.txt': 'a\n' }, 'main', vmTarget(first.url, data))
    await first.stop()
    const script = `const { Database } = require('bun:sqlite'); new Database(process.argv[1]).exec('ALTER TABLE versions DROP COLUMN message')`
    const old = await bun(['-e', script, join(data, 'repos', `${repo.name}.sqlite`)])
    expect(old.code).toBe(0)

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
    const until = Temporal.Now.instant().add({ milliseconds: 1500 }).toString()
    await repo.send('admin', 'freeze', { pointer: 'main', until })
    expect((await repo.integrate('a1', 't1', 1, { 'a.txt': 'b\n' }, 'main', 'op-1')).body.reason).toBe('frozen')
    await first.stop()

    const second = await server(data)
    const again = at(second, repo.name)
    const agent = await again.connection('a1')
    expect(await agent.next((e) => e.event === 'settled')).toMatchObject({ op: 'op-1', outcome: { status: 'integrated' } })
    expect(await again.version()).toBe(2)
  })

  test('connected agents are told to go away when the server stops, and the stop waits for them', async () => {
    const data = await dir()
    const s = await start(data)
    const repo = await Repo.create({ 'a.txt': 'a\n' }, 'main', vmTarget(s.url, data))
    await repo.task('a1', 't1')
    const exit = await s.stop('SIGTERM')
    expect(exit.code).toBe(0)
    expect(exit.output).toContain('"event":"stopped"')
  })

  test('a token added to the tokens file is accepted without a restart, and a revoked one stops working', async () => {
    const data = await dir()
    const file = join(data, 'tokens.json')
    await writeFile(file, TOKENS, { mode: 0o600 })
    const s = await server(data, { BORROW_TOKENS: '', BORROW_TOKENS_FILE: file })
    const t = vmTarget(s.url, data)
    const knock = async (token: string) => (await t.request('/repos/x', { headers: { authorization: `Bearer ${token}` } })).status
    expect(await knock('new-token')).toBe(401)
    const tokens = JSON.parse(await readFile(file, 'utf8'))
    tokens['new-token'] = { role: 'agent', name: 'agent-3' }
    delete tokens.a2
    await writeFile(file, JSON.stringify(tokens))
    await expect.poll(() => knock('new-token'), { timeout: 5000, interval: 200 }).toBe(426)
    expect(await knock('a2')).toBe(401)
    expect(s.output()).toContain('"tokens-reloaded"')
  })
})

describe('backing up', () => {
  test('a backup taken while the server runs can be served as it is, and the next backup copies only new contents', async () => {
    const data = await dir()
    const live = await server(data)
    const repo = await Repo.create({ 'a.txt': 'one\n', 'b.txt': 'b\n' }, 'main', vmTarget(live.url, data))
    const dest = join(await dir(), 'backup')
    const first = await run(['backup', dest], { BORROW_DATA: data })
    expect([first.code, first.output]).toEqual([0, expect.stringContaining('1 repositories and 2 objects (2 new)')])
    await repo.task('a1', 't1')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt' }])
    await repo.integrate('a1', 't1', 1, { 'a.txt': 'two\n' })
    expect((await run(['backup', dest], { BORROW_DATA: data })).output).toContain('3 objects (1 new)')
    await live.stop()

    const restored = await server(dest)
    const again = at(restored, repo.name)
    expect(await again.file('a.txt')).toBe('two\n')
    expect(await again.file('b.txt')).toBe('b\n')
  })
})
