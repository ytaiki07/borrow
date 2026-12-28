import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, inject, test } from 'vitest'

import { lines, Repo } from '../client.ts'
import { cli, tempDir } from './server.ts'

const cleanup: (() => Promise<unknown>)[] = []
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f()
})

async function dir() {
  const d = await tempDir()
  cleanup.push(() => d.remove())
  return d.path
}

const url = (repo: Repo) => `${inject('borrowUrl')}${repo.path}`
const agent = { BORROW_NAME: 'agent-1' }

async function cloned(repo: Repo) {
  const parent = await dir()
  const r = await cli(parent, ['clone', url(repo), 'wc'], agent)
  expect(r.code).toBe(0)
  return join(parent, 'wc')
}

describe('the client refuses what it cannot do', () => {
  test('an address that is not a repository URL, an unknown command or option, and missing arguments are usage errors', async () => {
    const d = await dir()
    for (const args of [
      ['clone', 'ftp://x/repos/a'],
      ['clone', 'http://x/a'],
      ['clone', 'http://x/repos/.hidden'],
      ['push', '--force'],
      ['clone'],
      ['frobnicate'],
    ]) {
      expect((await cli(d, args, agent)).code).toBe(2)
    }
  })

  test('--version, help and <command> --help answer without a working copy or a server', async () => {
    const d = await dir()
    expect(await cli(d, ['--version'], agent)).toMatchObject({ code: 0, output: 'borrow 0.1.0\n' })
    const all = await cli(d, ['help'], agent)
    expect([all.code, all.output.includes('BORROW_NAME')]).toEqual([0, true])
    for (const args of [['help', 'push'], ['push', '--help']]) {
      const r = await cli(d, args, agent)
      expect(r.code).toBe(0)
      expect(r.output).toContain('usage: borrow push [-m <message>] [--wait]')
    }
    const unknown = await cli(d, ['frobnicate'], agent)
    expect([unknown.code, unknown.output.startsWith('borrow: unknown command frobnicate')]).toEqual([2, true])
    expect((await cli(d, ['help', 'frobnicate'], agent)).code).toBe(2)
  })

  test('without BORROW_NAME or a login name, nothing is sent', async () => {
    const d = await dir()
    const r = await cli(d, ['clone', 'http://127.0.0.1:1/repos/a'], {})
    expect(r.code).toBe(1)
    expect(r.output).toContain('set BORROW_NAME')
  })

  test('commands that need a working copy say so outside one', async () => {
    for (const cmd of ['status', 'push', 'pull', 'log', 'diff']) {
      const r = await cli(await dir(), [cmd], agent)
      expect(r.output).toContain('not inside a borrow working copy')
    }
  })

  test('clone does not write into a directory that has files, and init does not run twice', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    const d = await dir()
    await mkdir(join(d, 'wc'))
    await writeFile(join(d, 'wc', 'x'), 'x')
    expect((await cli(d, ['clone', url(repo), 'wc'], agent)).output).toContain('not empty')
    const wc = await cloned(repo)
    expect((await cli(wc, ['init', url(new Repo())], { BORROW_NAME: 'admin' })).output).toContain('already inside')
  })

  test('init on a repository that exists is refused and leaves no working copy behind', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    const d = await dir()
    await writeFile(join(d, 'b.txt'), 'b\n')
    const r = await cli(d, ['init', url(repo)], { BORROW_NAME: 'admin' })
    expect([r.code, r.output.includes('already-initialized')]).toEqual([1, true])
    expect((await cli(d, ['status'], agent)).output).toContain('not inside')
  })

  test('pushing lines someone else changed after your version is refused, and nothing moves', async () => {
    const repo = await Repo.create({ 'a.txt': lines(3) })
    const wc = await cloned(repo)
    await repo.task('a2', 't2')
    await repo.borrow('a2', 't2', [{ pointer: 'main', region: 'a.txt#L2-2' }])
    await repo.integrate('a2', 't2', 1, { 'a.txt': lines(3).replace('line 2', 'theirs') })
    await writeFile(join(wc, 'a.txt'), lines(3).replace('line 2', 'mine'))
    const r = await cli(wc, ['push'], agent)
    expect(r.code).toBe(1)
    expect(r.output).toContain('a.txt line 2 (numbered as in v1) was changed (or the file deleted) on main after v1')
    expect(await repo.version()).toBe(2)
    expect(await readFile(join(wc, 'a.txt'), 'utf8')).toBe(lines(3).replace('line 2', 'mine'))
  })

  test('a whole file replaced from an old version after someone else changed it is refused', async () => {
    const repo = await Repo.create({ 'bin.dat': '\u0000a' })
    const wc = await cloned(repo)
    await repo.task('a2', 't2')
    await repo.borrow('a2', 't2', [{ pointer: 'main', region: 'bin.dat' }])
    await repo.integrate('a2', 't2', 1, { 'bin.dat': '\u0000b' })
    await writeFile(join(wc, 'bin.dat'), '\u0000c')
    const r = await cli(wc, ['push'], agent)
    expect(r.code).toBe(1)
    expect(r.output).toContain('was changed on main after v1')
  })

  test('pull takes the server\'s version of a binary file both changed, keeps yours aside, and still brings in the rest', async () => {
    const repo = await Repo.create({ 'bin.dat': '\u0000a', 'b.txt': 'b\n' })
    const wc = await cloned(repo)
    await repo.task('a2', 't2')
    await repo.borrow('a2', 't2', [
      { pointer: 'main', region: 'bin.dat' },
      { pointer: 'main', region: 'b.txt' },
    ])
    await repo.integrate('a2', 't2', 1, { 'bin.dat': '\u0000b', 'b.txt': 'B\n' })
    await writeFile(join(wc, 'bin.dat'), '\u0000c')
    const r = await cli(wc, ['pull'], agent)
    expect(r.code).toBe(1)
    expect(r.output).toContain('bin.dat changed here and on the server and cannot be merged (binary or over 32 MiB), so it has the server\'s version; yours is in .borrow/rejected/bin.dat')
    expect(await readFile(join(wc, 'b.txt'), 'utf8')).toBe('B\n')
    expect(await readFile(join(wc, 'bin.dat'), 'utf8')).toBe('\u0000b')
    expect(await readFile(join(wc, '.borrow', 'rejected', 'bin.dat'), 'utf8')).toBe('\u0000c')
    expect((await cli(wc, ['status'], agent)).output).toContain('on main at v2 (up to date)\nnothing changed')
  })

  test('pull settles files added on both sides, deleted on one side, or moved, and says what to redo', async () => {
    const repo = await Repo.create({ 'gone.txt': 'g\n', 'mine-gone.txt': 'm\n' })
    const wc = await cloned(repo)
    await repo.task('a2', 't2')
    await repo.borrow('a2', 't2', [
      { pointer: 'main', region: 'gone.txt' },
      { pointer: 'main', region: 'mine-gone.txt' },
      { pointer: 'main', region: 'new.txt' },
      { pointer: 'main', region: 'moved.txt' },
    ])
    await repo.integrate('a2', 't2', 1, { 'gone.txt': null, 'mine-gone.txt': 'theirs\n', 'new.txt': 'theirs\n', 'moved.txt': 'g\n' })
    await writeFile(join(wc, 'gone.txt'), 'edited\n')
    await rm(join(wc, 'mine-gone.txt'))
    await writeFile(join(wc, 'new.txt'), 'mine\n')
    const r = await cli(wc, ['pull'], agent)
    expect(r.code).toBe(1)
    expect(r.output).toContain('gone.txt was deleted on the server, so it is gone here too; your version is in .borrow/rejected/gone.txt. The server also added moved.txt')
    expect(r.output).toContain('you deleted mine-gone.txt, but the server changed it, so it is back with their change')
    expect(r.output).toContain('new.txt was added here and on the server, so it has the server\'s version; yours is in .borrow/rejected/new.txt')
    await expect(readFile(join(wc, 'gone.txt'), 'utf8')).rejects.toThrow()
    expect(await readFile(join(wc, '.borrow', 'rejected', 'gone.txt'), 'utf8')).toBe('edited\n')
    expect(await readFile(join(wc, 'mine-gone.txt'), 'utf8')).toBe('theirs\n')
    expect(await readFile(join(wc, 'new.txt'), 'utf8')).toBe('theirs\n')
    expect(await readFile(join(wc, '.borrow', 'rejected', 'new.txt'), 'utf8')).toBe('mine\n')
    expect((await cli(wc, ['status'], agent)).output).toContain('nothing changed')
  })

  test('pull keeps local changes to other lines of a file the server changed, and pushing them works', async () => {
    const repo = await Repo.create({ 'a.txt': lines(5) })
    const wc = await cloned(repo)
    await repo.task('a2', 't2')
    await repo.borrow('a2', 't2', [{ pointer: 'main', region: 'a.txt#L5-5' }])
    await repo.integrate('a2', 't2', 1, { 'a.txt': lines(5).replace('line 5', 'theirs') })
    await writeFile(join(wc, 'a.txt'), lines(5).replace('line 1', 'mine'))
    const r = await cli(wc, ['pull'], agent)
    expect(r.code).toBe(0)
    expect(r.output).toContain('merged a.txt')
    const both = lines(5).replace('line 1', 'mine').replace('line 5', 'theirs')
    expect(await readFile(join(wc, 'a.txt'), 'utf8')).toBe(both)
    expect((await cli(wc, ['push', '-m', 'mine'], agent)).code).toBe(0)
    expect(await repo.version()).toBe(3)
  })

  test('after a push is refused for the same lines, pull says which lines to redo and keeps the refused version', async () => {
    const repo = await Repo.create({ 'a.txt': lines(5) })
    const wc = await cloned(repo)
    await repo.task('a2', 't2')
    await repo.borrow('a2', 't2', [{ pointer: 'main', region: 'a.txt#L2-2' }])
    await repo.integrate('a2', 't2', 1, { 'a.txt': lines(5).replace('line 2', 'theirs') })
    const mine = lines(5).replace('line 2', 'mine').replace('line 4', 'also mine')
    await writeFile(join(wc, 'a.txt'), mine)
    const refused = await cli(wc, ['push'], agent)
    expect(refused.code).toBe(1)
    expect(refused.output).toContain('run `borrow pull`')
    const r = await cli(wc, ['pull'], agent)
    expect(r.code).toBe(1)
    expect(r.output).toContain("where the server changed the same lines, its version was kept:\n    line 2: theirs\n      yours: mine\n")
    expect(r.output).toContain('updated to v2: 1 written (1 merged with your changes), 0 removed')
    expect(r.output).toContain('.borrow/rejected/a.txt')
    expect(await readFile(join(wc, 'a.txt'), 'utf8')).toBe(lines(5).replace('line 2', 'theirs').replace('line 4', 'also mine'))
    expect(await readFile(join(wc, '.borrow', 'rejected', 'a.txt'), 'utf8')).toBe(mine)
    expect((await cli(wc, ['status'], agent)).output).toContain('on main at v2')
    await writeFile(join(wc, 'a.txt'), lines(5).replace('line 2', 'theirs and mine').replace('line 4', 'also mine'))
    expect((await cli(wc, ['push', '-m', 'redo'], agent)).code).toBe(0)
    expect(await repo.version()).toBe(3)
    // The copy is dropped once the push has the file.
    await expect(readFile(join(wc, '.borrow', 'rejected', 'a.txt'), 'utf8')).rejects.toThrow()
  })

  test('switch refuses while there are local changes', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    await repo.send('admin', 'createPointer', { name: 'release', from: 'main' })
    const wc = await cloned(repo)
    await writeFile(join(wc, 'a.txt'), 'mine\n')
    expect((await cli(wc, ['switch', 'release'], agent)).output).toContain('push or restore them before switching')
  })

  test('a file name the server cannot take is reported by status and left out of a push', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    const wc = await cloned(repo)
    await writeFile(join(wc, 'odd#name'), 'x')
    expect((await cli(wc, ['status'], agent)).output).toContain('! odd#name (cannot be tracked)')
    expect((await cli(wc, ['push'], agent)).output).toContain('nothing to push')
  })
})
