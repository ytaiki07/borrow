import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { afterEach, describe, expect, inject, test } from 'vitest'

import { lines, Repo } from '../../test/client.ts'
import { cli, tempDir } from '../../test/vm/server.ts'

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
const as = (token: string) => ({ BORROW_TOKEN: token })

async function ok(cwd: string, args: string[], token = 'a1') {
  const r = await cli(cwd, args, as(token))
  if (r.code !== 0) throw new Error(`borrow ${args.join(' ')} exited ${r.code}:\n${r.output}`)
  return r.output
}

async function cloned(repo: Repo, token = 'a1') {
  const parent = await dir()
  await ok(parent, ['clone', url(repo), 'wc'], token)
  return join(parent, 'wc')
}

const read = (wc: string, path: string) => readFile(join(wc, path), 'utf8')

describe('cloning and pulling', () => {
  test('a clone holds the files of the pointer, and status shows nothing changed', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n', 'src/b.txt': 'b\n' })
    const wc = await cloned(repo)
    expect(await read(wc, 'a.txt')).toBe('a\n')
    expect(await read(wc, 'src/b.txt')).toBe('b\n')
    const out = await ok(wc, ['status'])
    expect(out).toContain('on main at v1 (up to date)')
    expect(out).toContain('nothing changed')
  })

  test('pull brings in what others integrated and keeps local edits to files nobody else touched', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n', 'b.txt': 'b\n', 'gone.txt': 'g\n' })
    const wc = await cloned(repo)
    await writeFile(join(wc, 'b.txt'), 'mine\n')
    await repo.task('a2', 't2')
    await repo.borrow('a2', 't2', [
      { pointer: 'main', region: 'a.txt' },
      { pointer: 'main', region: 'gone.txt' },
      { pointer: 'main', region: 'new.txt' },
    ])
    await repo.integrate('a2', 't2', 1, { 'a.txt': 'A\n', 'gone.txt': null, 'new.txt': 'n\n' })
    expect(await ok(wc, ['pull'])).toContain('updated to v2')
    expect(await read(wc, 'a.txt')).toBe('A\n')
    expect(await read(wc, 'new.txt')).toBe('n\n')
    await expect(read(wc, 'gone.txt')).rejects.toThrow()
    expect(await read(wc, 'b.txt')).toBe('mine\n')
    expect(await ok(wc, ['status'])).toContain('M b.txt')
  })

  test('switch moves a clean working copy to another pointer', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    await repo.send('admin', 'createPointer', { name: 'release', from: 'main' })
    await repo.task('a2', 't2')
    await repo.borrow('a2', 't2', [{ pointer: 'release', region: 'a.txt' }])
    await repo.integrate('a2', 't2', 1, { 'a.txt': 'released\n' }, 'release')
    const wc = await cloned(repo)
    expect(await ok(wc, ['pointers'])).toMatch(/\* main {2}v1[\s\S]*release {2}v2/)
    expect(await ok(wc, ['switch', 'release'])).toContain('switched to release at v2')
    expect(await read(wc, 'a.txt')).toBe('released\n')
  })
})

describe('pushing', () => {
  test('push borrows the changed lines, integrates with a message, and log shows it', async () => {
    const repo = await Repo.create({ 'a.txt': lines(5), 'old.txt': 'o\n' })
    const wc = await cloned(repo)
    await writeFile(join(wc, 'a.txt'), lines(5).replace('line 2', 'two'))
    await writeFile(join(wc, 'new.txt'), 'n\n')
    await rm(join(wc, 'old.txt'))
    const st = await ok(wc, ['status'])
    expect(st).toContain('M a.txt')
    expect(st).toContain('A new.txt')
    expect(st).toContain('D old.txt')
    expect(await ok(wc, ['diff', 'a.txt'])).toContain('@@ -2,1 +2,1 @@\n-line 2\n+two\n')
    expect(await ok(wc, ['push', '-m', 'second line'])).toContain('v1 -> v2')
    expect(await repo.file('a.txt')).toBe(lines(5).replace('line 2', 'two'))
    expect(await repo.file('new.txt')).toBe('n\n')
    expect(await repo.file('old.txt')).toBeUndefined()
    const log = await ok(wc, ['log'])
    expect(log).toMatch(/\* v2 .* agent-1 {2}second line/)
    expect(log).toContain('v1 ')
    expect(await ok(wc, ['status'])).toContain('nothing changed')
    expect(await ok(wc, ['push'])).toContain('nothing to push')
  })

  test('two working copies that changed different lines of one file from the same version both push, and the second gets both changes', async () => {
    const repo = await Repo.create({ 'a.txt': lines(6) })
    const one = await cloned(repo, 'a1')
    const two = await cloned(repo, 'a2')
    await writeFile(join(one, 'a.txt'), lines(6).replace('line 1', 'one'))
    await writeFile(join(two, 'a.txt'), lines(6).replace('line 6', 'six'))
    await ok(one, ['push'], 'a1')
    expect(await ok(two, ['push'], 'a2')).toContain('also brought in 1 file(s)')
    const both = lines(6).replace('line 1', 'one').replace('line 6', 'six')
    expect(await read(two, 'a.txt')).toBe(both)
    expect(await repo.file('a.txt')).toBe(both)
    await ok(one, ['pull'], 'a1')
    expect(await read(one, 'a.txt')).toBe(both)
  })

  test('hold borrows lines before editing, another push waits with --wait, and the hold ends once its owner pushes', async () => {
    const repo = await Repo.create({ 'a.txt': lines(4) })
    const one = await cloned(repo, 'a1')
    const two = await cloned(repo, 'a2')
    const other = process.env.BORROW_CLI
    const [file, args] = other ? [other, ['hold', 'a.txt#L2-2']] : ['bun', [join(import.meta.dirname, '../../src/vm/main.ts'), 'hold', 'a.txt#L2-2']]
    const holder = spawn(file, args, {
      cwd: one,
      env: { PATH: process.env.PATH!, HOME: process.env.HOME!, ...as('a1') },
    })
    let held = ''
    const holderExit = new Promise<number | null>((ok) => holder.on('exit', ok))
    await new Promise<void>((ok) => holder.stdout.on('data', (d) => ((held += d), held.includes('holding') && ok())))
    expect(held).toContain('holding a.txt#L2-2 on main (from v1)')

    await writeFile(join(two, 'a.txt'), lines(4).replace('line 2', 'theirs'))
    const refused = await cli(two, ['push'], as('a2'))
    expect(refused.code).toBe(1)
    expect(refused.output).toContain('a.txt#L2-2 is held by agent-1')

    await writeFile(join(two, 'a.txt'), lines(4).replace('line 3', 'three'))
    await ok(two, ['push'], 'a2')
    await writeFile(join(one, 'a.txt'), lines(4).replace('line 2', 'mine'))
    await ok(one, ['push', '-m', 'held line'], 'a1')
    expect(await holderExit).toBe(0)
    expect(await repo.file('a.txt')).toBe(lines(4).replace('line 2', 'mine').replace('line 3', 'three'))
  })

  test('push --wait waits for a region held by someone else and goes through once it is returned', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    await repo.task('a2', 't2')
    await repo.borrow('a2', 't2', [{ pointer: 'main', region: 'a.txt' }])
    const wc = await cloned(repo)
    await writeFile(join(wc, 'a.txt'), 'mine\n')
    const pushing = cli(wc, ['push', '--wait'], as('a1'))
    await new Promise((r) => setTimeout(r, 800))
    await repo.send('a2', 'release', { task: 't2' })
    const r = await pushing
    expect(r.output).toContain('waiting for a.txt (agent-2)')
    expect(r.code).toBe(0)
    expect(await repo.file('a.txt')).toBe('mine\n')
  })

  test('restore puts back the version of a changed file and leaves new files alone', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n', 'd/b.txt': 'b\n' })
    const wc = await cloned(repo)
    await writeFile(join(wc, 'a.txt'), 'changed\n')
    await rm(join(wc, 'd/b.txt'))
    await writeFile(join(wc, 'new.txt'), 'n\n')
    await ok(wc, ['restore', '.'])
    expect(await read(wc, 'a.txt')).toBe('a\n')
    expect(await read(wc, 'd/b.txt')).toBe('b\n')
    expect(await read(wc, 'new.txt')).toBe('n\n')
  })
})

describe('creating a repository from a directory', () => {
  test('init uploads the directory except what .borrowignore leaves out, and others can clone it', async () => {
    const src = await dir()
    await writeFile(join(src, 'a.txt'), 'a\n')
    await writeFile(join(src, '.borrowignore'), 'build/\n*.log\n')
    await mkdir(join(src, 'build'))
    await writeFile(join(src, 'build', 'out.js'), 'x')
    await writeFile(join(src, 'debug.log'), 'x')
    const repo = new Repo()
    expect(await ok(src, ['init', url(repo)], 'admin')).toContain('with 2 files on main at v1')
    const wc = await cloned(repo, 'a2')
    expect(await read(wc, 'a.txt')).toBe('a\n')
    await expect(read(wc, 'debug.log')).rejects.toThrow()
    await expect(read(wc, 'build/out.js')).rejects.toThrow()
  })

  test('login saves a token so commands need no BORROW_TOKEN', async () => {
    const home = await dir()
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    const env = { XDG_CONFIG_HOME: home }
    expect((await cli(home, ['login', inject('borrowUrl')], env, 'a1\n')).code).toBe(0)
    expect((await cli(home, ['clone', url(repo), 'wc'], env)).code).toBe(0)
    expect(await read(join(home, 'wc'), 'a.txt')).toBe('a\n')
  })
})
