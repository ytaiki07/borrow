import { expect, test } from 'vitest'

import { lines, Repo } from '../test/client.ts'

test('integrations sent at once from an older version into different lines of one file all go in', async () => {
  const repo = await Repo.create({ 'a.txt': lines(40) })
  for (const t of ['t1', 't2', 't3']) await repo.task('a1', t)
  const edit = (n: number) => lines(40).replace(`line ${n}\n`, `edited ${n}\n`)
  for (const [t, n] of [['t1', 2], ['t2', 20], ['t3', 30]] as const) expect((await repo.borrow('a1', t, [{ pointer: 'main', region: `a.txt#L${n}-${n}`, base: 1 }])).status).toBe(200)
  expect((await repo.integrate('a1', 't1', 1, { 'a.txt': edit(2) })).status).toBe(200)
  const rs = await Promise.all([repo.integrate('a1', 't2', 1, { 'a.txt': edit(20) }), repo.integrate('a1', 't3', 1, { 'a.txt': edit(30) })])
  expect(rs.map((r) => r.status)).toEqual([200, 200])
  expect(await repo.file('a.txt')).toBe(lines(40).replace('line 2\n', 'edited 2\n').replace('line 20\n', 'edited 20\n').replace('line 30\n', 'edited 30\n'))
}, 10_000)

test('lines held in an older version can be integrated from a newer one when they are the same in both', async () => {
  const repo = await Repo.create({ 'a.txt': lines(10) })
  await repo.task('a1', 't1')
  await repo.task('a2', 't2')
  expect((await repo.borrow('a1', 't1', [{ pointer: 'main', region: 'a.txt#L8-9' }])).status).toBe(200)
  // Someone else adds two lines above, and the holder starts from that version.
  const v2 = `new\nnew\n${lines(10)}`
  expect((await repo.borrow('a2', 't2', [{ pointer: 'main', region: 'a.txt#L1-0' }])).status).toBe(200)
  expect((await repo.integrate('a2', 't2', 1, { 'a.txt': v2 })).status).toBe(200)
  const mine = v2.replace('line 8\n', 'eight\n')
  const r = await repo.integrate('a1', 't1', 2, { 'a.txt': mine })
  expect(r.status, JSON.stringify(r.body)).toBe(200)
  expect(await repo.file('a.txt')).toBe(mine)
})
