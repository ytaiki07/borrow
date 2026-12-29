import { expect, test } from 'vitest'

import { lines, Repo } from '../test/client.ts'

test('integrations sent at once from an older version into different lines of one file all go in', async () => {
  const repo = await Repo.create({ 'a.txt': lines(40) })
  const edit = (n: number) => lines(40).replace(`line ${n}\n`, `edited ${n}\n`)
  expect((await repo.integrate('a1', 't1', 1, { 'a.txt': edit(2) })).status).toBe(200)
  const rs = await Promise.all([repo.integrate('a1', 't2', 1, { 'a.txt': edit(20) }), repo.integrate('a1', 't3', 1, { 'a.txt': edit(30) })])
  expect(rs.map((r) => r.status)).toEqual([200, 200])
  expect(await repo.file('a.txt')).toBe(lines(40).replace('line 2\n', 'edited 2\n').replace('line 20\n', 'edited 20\n').replace('line 30\n', 'edited 30\n'))
}, 10_000)

test('a change made on a newer version goes in when the lines it changed are the same there', async () => {
  const repo = await Repo.create({ 'a.txt': lines(10) })
  // Someone else adds two lines above, and the agent starts from that version.
  const v2 = `new\nnew\n${lines(10)}`
  expect((await repo.integrate('a2', 't2', 1, { 'a.txt': v2 })).status).toBe(200)
  const mine = v2.replace('line 8\n', 'eight\n')
  const r = await repo.integrate('a1', 't1', 2, { 'a.txt': mine })
  expect(r.status, JSON.stringify(r.body)).toBe(200)
  expect(await repo.file('a.txt')).toBe(mine)
})

test('two tasks that append to the end of a file, or insert above its first line, both get in, the later one after', async () => {
  const repo = await Repo.create({ 'CHANGELOG.md': '# changes\n- one\n', 'mod.txt': 'body\n' })
  const entry = (n: string) => ({ 'CHANGELOG.md': `# changes\n- one\n- from ${n}\n`, 'mod.txt': `import ${n}\nbody\n` })
  expect((await repo.integrate('a1', 'x', 1, entry('x'))).status).toBe(200)
  const r = await repo.integrate('a2', 'y', 1, entry('y'))
  expect(r.status, JSON.stringify(r.body)).toBe(200)
  expect(await repo.file('CHANGELOG.md')).toBe('# changes\n- one\n- from x\n- from y\n')
  expect(await repo.file('mod.txt')).toBe('import x\nimport y\nbody\n')
})
