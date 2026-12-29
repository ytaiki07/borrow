import { env } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { describe, expect, test } from 'vitest'

import { Repo } from '../../test/client.ts'
import { once } from '../../test/host/host.ts'

const stub = (repo: Repo) => env.REPO.get(env.REPO.idFromName(repo.name))

// Runs the module's bw_init on the repository's database, as opening it again would.
const reopen = (repo: Repo) => runInDurableObject(stub(repo), (_, state) => state.storage.transactionSync(() => once(state.storage.sql, (e) => e.bw_init())))

const query = <T>(repo: Repo, q: string) => runInDurableObject(stub(repo), (_, state) => state.storage.sql.exec(q).toArray() as T[])

const schema = async (repo: Repo) => (await query<{ value: string }>(repo, "SELECT value FROM meta WHERE key = 'schema'"))[0]?.value

describe('the schema version', () => {
  test('a new repository records the schema it was made with', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    expect(await schema(repo)).toBe('8')
  })

  test('a repository from before versions had a message gains the column when it opens, and keeps its data', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    await query(repo, 'ALTER TABLE versions DROP COLUMN message')
    await query(repo, "DELETE FROM meta WHERE key = 'schema'")
    await reopen(repo)
    expect(await schema(repo)).toBe('8')
    const columns = await query<{ name: string }>(repo, "SELECT name FROM pragma_table_info('versions')")
    expect(columns.map((c) => c.name)).toContain('message')
    expect((await repo.send('admin', 'version', { version: 1 })).body.files).toHaveProperty('a.txt')
    // Opening again changes nothing.
    await reopen(repo)
    expect(await schema(repo)).toBe('8')
  })

  test('a repository written by a newer server is refused, not guessed at', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    await query(repo, "UPDATE meta SET value = '9' WHERE key = 'schema'")
    await expect(reopen(repo)).rejects.toThrow(/schema 9, newer than this server knows \(8\)/)
    expect(await schema(repo)).toBe('9')
  })

  test('a repository at schema 7 loses its borrows, waits and leases when it opens, and integrations keep working', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    await repo.send('a1', 'watch', { task: 't1', pointer: 'main', base: 1, names: ['f'] })
    await query(repo, 'DROP TABLE tasks')
    await query(repo, 'CREATE TABLE tasks (task TEXT PRIMARY KEY, agent TEXT NOT NULL, lease_until INTEGER NOT NULL, active_at INTEGER NOT NULL DEFAULT 0)')
    await query(repo, 'CREATE INDEX tasks_by_lease ON tasks (lease_until)')
    await query(repo, "INSERT INTO tasks (task, agent, lease_until) VALUES ('t1', 'agent-1', 0)")
    await query(repo, 'CREATE TABLE borrows (id INTEGER PRIMARY KEY, task TEXT NOT NULL)')
    await query(repo, 'CREATE TABLE waits (id INTEGER PRIMARY KEY, task TEXT NOT NULL)')
    await query(repo, "ALTER TABLE freezes ADD COLUMN borrow TEXT NOT NULL DEFAULT 'allow'")
    await query(repo, 'ALTER TABLE watches DROP COLUMN until')
    await query(repo, "UPDATE meta SET value = '7' WHERE key = 'schema'")
    await reopen(repo)
    expect(await schema(repo)).toBe('8')
    const tables = (await query<{ name: string }>(repo, "SELECT name FROM sqlite_master WHERE type = 'table'")).map((t) => t.name)
    expect(tables).not.toContain('borrows')
    expect(tables).not.toContain('waits')
    const columns = async (table: string) => (await query<{ name: string }>(repo, `SELECT name FROM pragma_table_info('${table}')`)).map((c) => c.name)
    expect(await columns('tasks')).toEqual(['task', 'agent', 'at'])
    expect(await columns('freezes')).not.toContain('borrow')
    expect(await columns('watches')).toContain('until')
    expect((await repo.integrate('a1', 't1', 1, { 'a.txt': 'b\n' })).body.status).toBe('integrated')
  })

  test('a repository at schema 1 gains the look-ahead columns of waiting integrations, and they keep working', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    await repo.send('admin', 'condition', { pointer: 'main', check: 'ci' })
    const q = await repo.integrate('a1', 't1', 1, { 'a.txt': 'b\n' }, 'main', 'op-1')
    await query(repo, 'ALTER TABLE pending DROP COLUMN ahead')
    await query(repo, 'ALTER TABLE pending DROP COLUMN announced')
    await query(repo, "UPDATE meta SET value = '1' WHERE key = 'schema'")
    await reopen(repo)
    expect(await schema(repo)).toBe('8')
    const columns = (await query<{ name: string }>(repo, "SELECT name FROM pragma_table_info('pending')")).map((c) => c.name)
    expect(columns).toEqual(expect.arrayContaining(['ahead', 'announced']))
    await repo.send('ci', 'check', { tree: q.body.trees.main, name: 'ci', passed: true })
    expect(await repo.version()).toBe(2)
  })
})

describe('trees kept as shared nodes', () => {
  const files = (n: number, changed = -1) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`src/f${i}.txt`, i === changed ? 'changed\n' : `${i}\n`]))
  const stored = async (repo: Repo) =>
    (await query<{ n: number; bytes: number }>(repo, 'SELECT count(*) AS n, coalesce(sum(length(files)), 0) AS bytes FROM tree_nodes'))[0]!

  test('a version that changes one file of 2,000 stores one or two new nodes, not the whole tree', async () => {
    const repo = await Repo.create(files(2000))
    const before = await stored(repo)
    expect(before.n).toBeGreaterThan(10)
    expect((await repo.integrate('a1', 't1', 1, { 'src/f1234.txt': 'changed\n' })).status).toBe(200)
    const after = await stored(repo)
    expect(after.n - before.n).toBeLessThanOrEqual(2)
    // The new version's own rows: its list of nodes and the node it changed.
    expect(after.bytes - before.bytes).toBeLessThan(before.bytes / 10)
    expect(await repo.file('src/f1234.txt')).toBe('changed\n')
    expect(await repo.file('src/f7.txt')).toBe('7\n')
    expect(Object.keys((await repo.send('admin', 'version', { version: 1 })).body.files)).toHaveLength(2000)
  }, 30_000)

  test('a repository at schema 2, whose trees are whole, has them split into nodes when it opens', async () => {
    const repo = await Repo.create(files(300))
    const tree = (await query<{ hash: string }>(repo, 'SELECT hash FROM trees'))[0]!.hash
    const whole = JSON.stringify((await repo.send('admin', 'version', { version: 1 })).body.files)
    await query(repo, `UPDATE trees SET files = '${whole.replaceAll("'", "''")}'`)
    await query(repo, 'DELETE FROM tree_nodes')
    await query(repo, "UPDATE meta SET value = '2' WHERE key = 'schema'")
    await reopen(repo)
    expect(await schema(repo)).toBe('8')
    expect((await query<{ hash: string }>(repo, 'SELECT hash FROM trees'))[0]!.hash).toBe(tree)
    expect((await stored(repo)).n).toBeGreaterThan(1)
    expect(Object.keys((await repo.send('admin', 'version', { version: 1 })).body.files)).toHaveLength(300)
    expect(await repo.file('src/f299.txt')).toBe('299\n')
  })

  test('gc drops the nodes of trees nobody keeps', async () => {
    const repo = await Repo.create(files(200))
    await query(repo, "INSERT INTO tree_nodes (hash, files) VALUES ('" + '0'.repeat(64) + "', '{}')")
    await repo.send('admin', 'gc', { graceMs: 0 })
    expect((await query<{ n: number }>(repo, "SELECT count(*) AS n FROM tree_nodes WHERE hash = '" + '0'.repeat(64) + "'"))[0]!.n).toBe(0)
    expect(Object.keys((await repo.send('admin', 'version', { version: 1 })).body.files)).toHaveLength(200)
  })
})
