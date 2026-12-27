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
    expect(await schema(repo)).toBe('2')
  })

  test('a repository from before versions had a message gains the column when it opens, and keeps its data', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    await query(repo, 'ALTER TABLE versions DROP COLUMN message')
    await query(repo, "DELETE FROM meta WHERE key = 'schema'")
    await reopen(repo)
    expect(await schema(repo)).toBe('2')
    const columns = await query<{ name: string }>(repo, "SELECT name FROM pragma_table_info('versions')")
    expect(columns.map((c) => c.name)).toContain('message')
    expect((await repo.send('admin', 'version', { version: 1 })).body.files).toHaveProperty('a.txt')
    // Opening again changes nothing.
    await reopen(repo)
    expect(await schema(repo)).toBe('2')
  })

  test('a repository written by a newer server is refused, not guessed at', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    await query(repo, "UPDATE meta SET value = '3' WHERE key = 'schema'")
    await expect(reopen(repo)).rejects.toThrow(/schema 3, newer than this server knows \(2\)/)
    expect(await schema(repo)).toBe('3')
  })
  test('a repository at schema 1 gains the look-ahead columns of waiting integrations, and they keep working', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    await repo.send('admin', 'condition', { pointer: 'main', check: 'ci' })
    await repo.task('a1', 't1')
    await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt' }])
    const q = await repo.integrate('a1', 't1', 1, { 'a.txt': 'b\n' }, 'main', 'op-1')
    await query(repo, 'ALTER TABLE pending DROP COLUMN ahead')
    await query(repo, 'ALTER TABLE pending DROP COLUMN announced')
    await query(repo, "UPDATE meta SET value = '1' WHERE key = 'schema'")
    await reopen(repo)
    expect(await schema(repo)).toBe('2')
    const columns = (await query<{ name: string }>(repo, "SELECT name FROM pragma_table_info('pending')")).map((c) => c.name)
    expect(columns).toEqual(expect.arrayContaining(['ahead', 'announced']))
    await repo.send('ci', 'check', { tree: q.body.trees.main, name: 'ci', passed: true })
    expect(await repo.version()).toBe(2)
  })
})
