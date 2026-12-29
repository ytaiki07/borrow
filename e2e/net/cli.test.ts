import { chmod, mkdir, readdir, readFile, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { execFileSync, spawn } from 'node:child_process'
import { connect } from 'node:net'
import { createServer } from 'node:tls'
import { createHash } from 'node:crypto'
import { afterEach, describe, expect, inject, test } from 'vitest'

import { lines, Repo } from '../../test/client.ts'
import { cli, cliPath, tempDir } from '../../test/net/server.ts'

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
import { PEOPLE, type Token } from '../../test/client.ts'

const as = (who: Token) => ({ BORROW_NAME: PEOPLE[who].name })

async function ok(cwd: string, args: string[], who: Token = 'a1') {
  const r = await cli(cwd, args, as(who))
  if (r.code !== 0) throw new Error(`borrow ${args.join(' ')} exited ${r.code}:\n${r.output}`)
  return r.output
}

async function cloned(repo: Repo, who: Token = 'a1') {
  const parent = await dir()
  await ok(parent, ['clone', url(repo), 'wc'], who)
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

  test('status takes a file\'s hash from .borrow/index.json while its size, times and inode stay the same', async () => {
    const repo = await Repo.create({ 'a.txt': 'aaaa\n', 'b.txt': 'b\n' })
    const wc = await cloned(repo)
    expect(await ok(wc, ['status'])).toContain('nothing changed')
    const indexPath = join(wc, '.borrow', 'index.json')
    const index = JSON.parse(await readFile(indexPath, 'utf8')) as Record<string, string>
    expect(Object.keys(index).sort()).toEqual(['a.txt', 'b.txt'])
    // Rewrite the remembered hash of a.txt: status trusts it, which shows it did not read a.txt again.
    index['a.txt'] = (index['a.txt'] ?? '').replace(/[0-9a-f]{64}$/, '0'.repeat(64))
    await writeFile(indexPath, JSON.stringify(index))
    const out = await ok(wc, ['status'])
    expect(out).toContain('M a.txt')
    expect(out).not.toContain('b.txt')
  })

  test('status sees an edit that keeps the size and puts the modification time back', async () => {
    const repo = await Repo.create({ 'a.txt': 'aaaa\n' })
    const wc = await cloned(repo)
    expect(await ok(wc, ['status'])).toContain('nothing changed')
    const file = join(wc, 'a.txt')
    const before = await stat(file)
    await writeFile(file, 'bbbb\n')
    await utimes(file, before.atime, before.mtime)
    expect(await ok(wc, ['status'])).toContain('M a.txt')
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

  test('switch -c creates a pointer at the working copy\'s version and keeps local changes; a push without -m names its files in log', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n', 'b.txt': 'b\n' })
    const wc = await cloned(repo)
    await writeFile(join(wc, 'a.txt'), 'A\n')
    expect(await ok(wc, ['switch', '-c', 'feature/x'])).toContain('created feature/x at v1 and switched to it')
    expect(await ok(wc, ['pointers'])).toContain('* feature/x  v1')
    await ok(wc, ['push'])
    expect(await repo.file('a.txt', 'feature/x')).toBe('A\n')
    expect(await repo.file('a.txt')).toBe('a\n')
    expect(await ok(wc, ['log'])).toMatch(/\* v2 .* agent-1 {2}change a\.txt/)
    const again = await cli(wc, ['switch', '-c', 'main'], as('a1'))
    expect(again.output).toContain('creating main refused: a pointer with that name already exists')
  })

  test('merge brings another pointer\'s changes in, and a second merge brings only what is new', async () => {
    const repo = await Repo.create({ 'f.txt': 'a\nb\nc\nd\n', 'run.sh': '#!/bin/sh\n' })
    const feat = await cloned(repo, 'a1')
    await ok(feat, ['switch', '-c', 'feat'], 'a1')
    await writeFile(join(feat, 'f.txt'), 'a\nb\nc\nd\nfeat1\n')
    await ok(feat, ['push'], 'a1')
    const main = await cloned(repo, 'a2')
    await writeFile(join(main, 'f.txt'), 'main0\na\nb\nc\nd\n')
    await ok(main, ['push'], 'a2')
    expect(await ok(main, ['merge', 'feat'], 'a2')).toContain('merged feat (v2, from v1) into your working copy')
    expect(await ok(main, ['status'], 'a2')).toContain('merging feat (v2)')
    expect(await ok(main, ['restore', '.'], 'a2')).toContain('nothing is left of the merge of feat')
    expect(await ok(main, ['status'], 'a2')).not.toContain('merging')
    await ok(main, ['merge', 'feat'], 'a2')
    await ok(main, ['push'], 'a2')
    expect(await repo.file('f.txt')).toBe('main0\na\nb\nc\nd\nfeat1\n')
    expect(await ok(main, ['log', '-n', '1'], 'a2')).toContain('merge feat (v2)')
    expect(await ok(main, ['merge', 'feat'], 'a2')).toContain('main already has everything on feat (v2)')
    await writeFile(join(feat, 'f.txt'), 'a\nb\nc\nd\nfeat1\nfeat2\n')
    await ok(feat, ['push'], 'a1')
    await ok(main, ['merge', 'feat'], 'a2')
    await ok(main, ['push'], 'a2')
    expect(await repo.file('f.txt')).toBe('main0\na\nb\nc\nd\nfeat1\nfeat2\n')
  })

  test('with no executable file left, .borrow-exec goes away', async () => {
    const src = await dir()
    await writeFile(join(src, 'run.sh'), '#!/bin/sh\n')
    await chmod(join(src, 'run.sh'), 0o755)
    const repo = new Repo()
    await ok(src, ['init', url(repo)], 'admin')
    await chmod(join(src, 'run.sh'), 0o644)
    expect(await ok(src, ['status'], 'admin')).toContain('D .borrow-exec')
    expect(await ok(src, ['push'], 'admin')).toContain('pushed 1 file(s)')
    expect(await repo.file('.borrow-exec')).toBeUndefined()
    expect(await repo.send('admin', 'version', { version: await repo.version() }).then((r) => r.body.message)).toBe('change .borrow-exec')
  })

  test('clone says plainly when there is no repository at the URL, or no such pointer', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    const none = await cli(await dir(), ['clone', url(new Repo()), 'x'], as('a1'))
    expect(none.output).toContain('yet; check the URL, or make one there with `borrow init`')
    const wrong = await cli(await dir(), ['clone', url(repo), 'x', '-p', 'dev'], as('a1'))
    expect(wrong.output).toMatch(/has no pointer dev; it has main/)
  })

  test('refusals read as words, with no raw JSON', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    const wc = await cloned(repo)
    const far = await cli(wc, ['hold', 'a.txt#L99-100'], as('a1'))
    expect(far.output).toContain('hold refused: those lines are past the end of the file (a.txt#L99-100)')
    const none = await cli(wc, ['switch', 'nope'], as('a1'))
    expect(none.output).toContain('there is no such pointer; `borrow pointers` lists them (nope)')
    for (const r of [far, none]) expect(r.output).not.toContain('{')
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
    expect(log).toMatch(/ v1 .* admin {2}\(initial version\)/)
    expect(await ok(wc, ['status'])).toContain('nothing changed')
    expect(await ok(wc, ['push'])).toContain('nothing to push')
  })

  test('a push whose answer was lost asks what became of it, and does not integrate twice', async () => {
    const repo = await Repo.create({ 'a.txt': 'one\n' })
    const wc = await cloned(repo)
    await writeFile(join(wc, 'a.txt'), 'two\n')
    // The server took this push, but its answer never reached the working copy.
    const task = JSON.parse(await read(wc, '.borrow/state.json')).task as string
    await repo.task('a1', task)
    await repo.borrow('a1', task, [{ pointer: 'main', region: 'a.txt' }])
    expect((await repo.integrate('a1', task, 1, { 'a.txt': 'two\n' }, 'main', 'op-lost')).body.status).toBe('integrated')
    await writeFile(join(wc, '.borrow', 'push.json'), JSON.stringify({ op: 'op-lost', base: 1 }))
    const out = await ok(wc, ['push'])
    expect(out).toContain('the earlier push went through')
    expect(out).toContain('v1 -> v2')
    expect(await repo.version()).toBe(2)
    expect(await ok(wc, ['status'])).toContain('nothing changed')
    await expect(readFile(join(wc, '.borrow', 'push.json'))).rejects.toThrow()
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
    const holder = spawn(cliPath(), ['hold', 'a.txt#L2-2'], {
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

  test('hold --background returns at once and keeps the region until it is pushed', async () => {
    const repo = await Repo.create({ 'a.txt': lines(4) })
    const one = await cloned(repo, 'a1')
    const out = await ok(one, ['hold', '--background', 'a.txt#L2-2'], 'a1')
    expect(out).toContain('holding a.txt#L2-2 on main (from v1)')
    expect(await ok(one, ['status'], 'a1')).toContain('  holding a.txt#L2-2 on main')
    await repo.task('a2', 't2')
    expect((await repo.borrow('a2', 't2', [{ pointer: 'main', region: 'a.txt#L2-2' }])).body.reason).toBe('busy')
    // The holder hears that someone wanted what it holds.
    let heard = ''
    for (let i = 0; i < 25 && !heard.includes('someone tried to take'); i++) {
      await new Promise((r) => setTimeout(r, 200))
      heard = await readFile(join(one, '.borrow', 'hold.log'), 'utf8')
    }
    expect(heard).toContain('someone tried to take a.txt#L2-2')
    await writeFile(join(one, 'a.txt'), lines(4).replace('line 2', 'mine'))
    await ok(one, ['push'], 'a1')
    expect(await repo.file('a.txt')).toBe(lines(4).replace('line 2', 'mine'))
    // The holder in the background finds nothing held any more and stops.
    let left = 0
    for (let i = 0; i < 50; i++) {
      left = (await readFile(join(one, '.borrow', 'hold.log'), 'utf8')).includes('nothing is held any more') ? 0 : 1
      if (left === 0) break
      await new Promise((r) => setTimeout(r, 200))
    }
    expect(left).toBe(0)
    expect((await repo.borrow('a2', 't2', [{ pointer: 'main', region: 'a.txt#L2-2' }])).status).toBe(200)
  })

  test('push is refused when someone changed a function the change calls, even on other lines; --no-symbols lets it in', async () => {
    const api = 'export function total(items) {\n  return items.length\n}\n'
    const use = 'import { total } from "./api"\n\nconsole.log("start")\n'
    const repo = await Repo.create({ 'api.ts': api, 'use.ts': use })
    const one = await cloned(repo, 'a1')
    const two = await cloned(repo, 'a2')
    await writeFile(join(two, 'api.ts'), api.replace('total(items)', 'total(items, tax)'))
    await ok(two, ['push'], 'a2')
    await writeFile(join(one, 'use.ts'), use.replace('console.log("start")', 'console.log(total([1]))'))
    const refused = await cli(one, ['push'], as('a1'))
    expect(refused.code).toBe(1)
    expect(refused.output).toContain('changed what your change relies on or declares: total')
    expect(refused.output).not.toContain('{')
    // After pulling, the change is made again against the new parameters and goes in.
    await ok(one, ['pull'], 'a1')
    await writeFile(join(one, 'use.ts'), use.replace('console.log("start")', 'console.log(total([1], 0))'))
    await ok(one, ['push'], 'a1')
    expect(await repo.file('use.ts')).toBe(use.replace('console.log("start")', 'console.log(total([1], 0))'))
    // The other way round: changing total again is refused while a call added since is unseen.
    await writeFile(join(two, 'api.ts'), (await read(two, 'api.ts')).replace('total(items, tax)', 'total(items, tax, rate)'))
    expect((await cli(two, ['push'], as('a2'))).output).toContain('declares: total')
    await ok(two, ['pull'], 'a2')
    await ok(two, ['push'], 'a2')
    // A comment that only mentions the name can be pushed without the check.
    await writeFile(join(one, 'use.ts'), (await read(one, 'use.ts')) + '// total\n')
    expect((await cli(one, ['push'], as('a1'))).code).toBe(1)
    await ok(one, ['push', '--no-symbols'], 'a1')
  })

  test('push --rewrite carries a refactoring across a call someone else just added, instead of being refused', async () => {
    const api = 'export function total(items) {\n  return items.length\n}\n'
    const use = 'import { total } from "./api"\n\nconsole.log("start")\n'
    const repo = await Repo.create({ 'api.ts': api, 'use.ts': use })
    const one = await cloned(repo, 'a1')
    const two = await cloned(repo, 'a2')
    await writeFile(join(one, 'use.ts'), use.replace('console.log("start")', 'console.log(total(items))'))
    await ok(one, ['push'], 'a1')
    await writeFile(join(two, 'api.ts'), api.replace('total(items)', 'total(items, 0)'))
    expect((await cli(two, ['push', '--rewrite', 'total(items)'], as('a2'))).output).toContain("--rewrite takes '<from> => <to>'")
    await ok(two, ['push', '--rewrite', 'total(items) => total(items, 0)'], 'a2')
    expect(await repo.file('use.ts')).toBe(use.replace('console.log("start")', 'console.log(total(items, 0))'))
    expect(await read(two, 'use.ts')).toBe(use.replace('console.log("start")', 'console.log(total(items, 0))'))
  })

  test('hold --read makes a push fail when someone changes what was read, and release gives it back', async () => {
    const repo = await Repo.create({ 'api.txt': 'v1\n', 'use.txt': 'calls v1\n' })
    const one = await cloned(repo, 'a1')
    const two = await cloned(repo, 'a2')
    expect(await ok(one, ['hold', '--read', '--background', 'api.txt'], 'a1')).toContain('reading api.txt')
    // Reading does not stop anyone else from writing.
    await writeFile(join(two, 'api.txt'), 'v2\n')
    await ok(two, ['push'], 'a2')
    await writeFile(join(one, 'use.txt'), 'calls v1 more\n')
    const refused = await cli(one, ['push'], as('a1'))
    expect(refused.code).toBe(1)
    expect(refused.output).toContain('a file you read was changed by someone else; run `borrow pull` and push again (api.txt)')
    expect(refused.output).not.toContain('{')
    // The push borrowed its lines in the integration, so its refusal gave back only those: the
    // hold stays until released.
    expect(refused.output).not.toContain('gave back')
    expect(await ok(one, ['status'], 'a1')).toContain('api.txt')
    await ok(one, ['release'], 'a1')
    await ok(one, ['pull'], 'a1')
    await ok(one, ['push'], 'a1')
    expect(await repo.file('use.txt')).toBe('calls v1 more\n')
  })

  test('a hold refused because someone else holds the lines says to wait with the hold, not with push', async () => {
    const repo = await Repo.create({ 'a.txt': lines(6) })
    const one = await cloned(repo, 'a1')
    const two = await cloned(repo, 'a2')
    await ok(one, ['hold', '--background', 'a.txt#L1-3'], 'a1')
    const r = await cli(two, ['hold', 'a.txt#L2-2'], as('a2'))
    expect(r.code).toBe(1)
    expect(r.output).toContain('someone else holds what you asked for')
    expect(r.output).toContain('run `borrow hold --wait a.txt#L2-2`')
    expect(r.output).not.toContain('push --wait')
    await ok(one, ['release'], 'a1')
  })

  test('push --wait that waited while the pointer moved goes through without telling you to pull', async () => {
    const repo = await Repo.create({ 'a.txt': lines(6) })
    const one = await cloned(repo, 'a1')
    const two = await cloned(repo, 'a2')
    await ok(one, ['hold', '--background', 'a.txt#L1-2'], 'a1')
    await writeFile(join(one, 'a.txt'), lines(6).replace('line 1', 'one'))
    await writeFile(join(two, 'a.txt'), lines(6).replace('line 2', 'two'))
    const second = spawn(cliPath(), ['push', '--wait'], { cwd: two, env: { PATH: process.env.PATH!, HOME: process.env.HOME!, ...as('a2') } })
    let said = ''
    second.stderr.on('data', (d) => (said += d))
    second.stdout.on('data', (d) => (said += d))
    for (let i = 0; i < 50 && !said.includes('waiting for'); i++) await new Promise((r) => setTimeout(r, 100))
    await ok(one, ['push'], 'a1')
    const code = await new Promise<number | null>((done) => second.on('exit', done))
    expect(code).toBe(0)
    expect(said).not.toContain('before editing what you hold')
    expect(await repo.file('a.txt')).toBe(lines(6).replace('line 1', 'one').replace('line 2', 'two'))
  })

  test('two holders that each push into what the other holds: the second hears it would deadlock and what to do', async () => {
    const repo = await Repo.create({ 'a.txt': lines(6) })
    const one = await cloned(repo, 'a1')
    const two = await cloned(repo, 'a2')
    await ok(one, ['hold', '--background', 'a.txt#L1-1'], 'a1')
    await ok(two, ['hold', '--background', 'a.txt#L6-6'], 'a2')
    await writeFile(join(one, 'a.txt'), lines(6).replace('line 6', 'six'))
    await writeFile(join(two, 'a.txt'), lines(6).replace('line 1', 'one'))
    const first = spawn(cliPath(), ['push', '--wait'], { cwd: one, env: { PATH: process.env.PATH!, HOME: process.env.HOME!, ...as('a1') } })
    let waiting = ''
    first.stderr.on('data', (d) => (waiting += d))
    for (let i = 0; i < 50 && !waiting.includes('waiting for'); i++) await new Promise((r) => setTimeout(r, 100))
    const r = await cli(two, ['push', '--wait'], as('a2'))
    expect(r.code).toBe(1)
    expect(r.output).toContain('a.txt#L1-1 (agent-1) would deadlock')
    expect(r.output).toContain('run `borrow release`')
    await ok(two, ['release'], 'a2')
    const code = await new Promise<number | null>((done) => first.on('exit', done))
    expect(code).toBe(0)
    expect(await repo.file('a.txt')).toBe(lines(6).replace('line 6', 'six'))
  })

  test('Ctrl-C on hold gives the regions back at once, without waiting for the lease', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    const wc = await cloned(repo, 'a1')
    const holder = spawn(cliPath(), ['hold', 'a.txt'], { cwd: wc, env: { PATH: process.env.PATH!, HOME: process.env.HOME!, ...as('a1') } })
    const exit = new Promise<number | null>((ok) => holder.on('exit', ok))
    let out = ''
    await new Promise<void>((ok) => holder.stdout.on('data', (d) => ((out += d), out.includes('holding') && ok())))
    await repo.task('a2', 't2')
    expect((await repo.borrow('a2', 't2', [{ pointer: 'main', region: 'a.txt' }])).status).toBe(409)
    holder.kill('SIGINT')
    expect(await exit).toBe(130)
    expect((await repo.borrow('a2', 't2', [{ pointer: 'main', region: 'a.txt' }])).status).toBe(200)
  })

  test('Ctrl-C while push --wait waits withdraws the wait and pushes nothing', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    await repo.task('a2', 't2')
    await repo.borrow('a2', 't2', [{ pointer: 'main', region: 'a.txt' }])
    const wc = await cloned(repo)
    await writeFile(join(wc, 'a.txt'), 'mine\n')
    const pusher = spawn(cliPath(), ['push', '--wait'], { cwd: wc, env: { PATH: process.env.PATH!, HOME: process.env.HOME!, ...as('a1') } })
    const exit = new Promise<number | null>((ok) => pusher.on('exit', ok))
    let err = ''
    await new Promise<void>((ok) => pusher.stderr.on('data', (d) => ((err += d), err.includes('waiting for') && ok())))
    pusher.kill('SIGINT')
    expect(await exit).toBe(130)
    await repo.send('a2', 'release', { task: 't2' })
    // Had the wait stayed in line, it would have taken a.txt as soon as it was returned.
    await repo.task('a2', 't3')
    expect((await repo.borrow('a2', 't3', [{ pointer: 'main', region: 'a.txt' }])).status).toBe(200)
    expect(await repo.version()).toBe(1)
  })

  test('pull refuses to write a new file through a symbolic link to a directory outside', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    const wc = await cloned(repo)
    const outside = await dir()
    await symlink(outside, join(wc, 'd'))
    await repo.task('a2', 't2')
    await repo.borrow('a2', 't2', [{ pointer: 'main', region: 'd/new.txt' }])
    await repo.integrate('a2', 't2', 1, { 'd/new.txt': 'theirs\n' })
    const r = await cli(wc, ['pull'], as('a1'))
    expect(r.code).toBe(1)
    expect(r.output).toContain('symbolic link')
    expect(await readdir(outside)).toEqual([])
  })

  test('Ctrl-C while push waits for a check withdraws the integration and gives the borrows back', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    await repo.send('admin', 'condition', { pointer: 'main', check: 'ci' })
    const wc = await cloned(repo)
    await writeFile(join(wc, 'a.txt'), 'mine\n')
    const pusher = spawn(cliPath(), ['push'], { cwd: wc, env: { PATH: process.env.PATH!, HOME: process.env.HOME!, ...as('a1') } })
    const exit = new Promise<number | null>((ok) => pusher.on('exit', ok))
    let err = ''
    await new Promise<void>((ok) => pusher.stderr.on('data', (d) => ((err += d), err.includes('waiting for required checks') && ok())))
    pusher.kill('SIGINT')
    expect(await exit).toBe(130)
    expect(err).toContain('withdrawn')
    expect((await repo.send('ci', 'pending')).body).toEqual([])
    await repo.task('a2', 't2')
    expect((await repo.borrow('a2', 't2', [{ pointer: 'main', region: 'a.txt' }])).status).toBe(200)
    expect(await repo.version()).toBe(1)
  })

  test('a file over 1 MiB goes as chunks and comes back whole, and an edit sends only the chunks it changed', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    // The objects the repository has on the server's disk (workerd keeps one JSON file per object).
    const count = async () => {
      const dir = join(inject('borrowData'), 'r2', 'objects')
      let n = 0
      for (const name of await readdir(dir)) if ((await readFile(join(dir, name), 'utf8')).includes(`borrow-objects/${repo.name}/`)) n++
      return n
    }
    const big = new Uint8Array(10 * 1024 * 1024)
    for (let i = 0; i < big.length; i += 65536) big.set(crypto.getRandomValues(new Uint8Array(65536)), i)
    const wc = await cloned(repo)
    await writeFile(join(wc, 'big.bin'), big)
    await ok(wc, ['push'])
    // The version names the file by its bytes; the manifest is kept under that name.
    const hash = (await repo.send('admin', 'version', { version: 2 })).body.files['big.bin']
    expect(hash).toBe(createHash('sha256').update(big).digest('hex'))
    const manifest = await repo.text(hash)
    expect(manifest.startsWith('\u0000borrow-chunks 2\n')).toBe(true)
    const sizes = manifest.split('\n').slice(1, -1).map((l) => Number(l.split(' ')[1]))
    expect(sizes.reduce((a, b) => a + b, 0)).toBe(big.length)
    expect(Math.max(...sizes)).toBeLessThanOrEqual(256 * 1024)
    expect(sizes.length).toBeGreaterThan(40)
    expect(await ok(wc, ['status'])).toContain('nothing changed')
    const other = await cloned(repo, 'a2')
    expect(new Uint8Array(await readFile(join(other, 'big.bin')))).toEqual(big)
    const before = await count()
    big[5 * 1024 * 1024] = big[5 * 1024 * 1024]! ^ 1
    await writeFile(join(wc, 'big.bin'), big)
    await ok(wc, ['push'])
    // The manifest and the one or two chunks around the edit.
    expect((await count()) - before).toBeLessThanOrEqual(3)
    await ok(other, ['pull'], 'a2')
    expect(new Uint8Array(await readFile(join(other, 'big.bin')))).toEqual(big)
    // A local change to it is thrown away from the local copy of the objects.
    const edited = big.slice()
    edited[100] = edited[100]! ^ 1
    await writeFile(join(other, 'big.bin'), edited)
    await ok(other, ['restore', 'big.bin'], 'a2')
    expect(new Uint8Array(await readFile(join(other, 'big.bin')))).toEqual(big)
    expect(await ok(other, ['status'], 'a2')).toContain('nothing changed')
  })

  test('two agents changing far-apart lines of a text file over 1 MiB: the second is refused, then pull merges and its push goes in', async () => {
    const big = Array.from({ length: 60_000 }, (_, i) => `row ${i} ${'x'.repeat(20)}\n`).join('')
    expect(big.length).toBeGreaterThan(1024 * 1024)
    const repo = await Repo.create({ 'data.csv': big })
    const one = await cloned(repo, 'a1')
    const two = await cloned(repo, 'a2')
    await writeFile(join(one, 'data.csv'), big.replace('row 10 ', 'row 10 first '))
    await ok(one, ['push', '-m', 'first'], 'a1')
    await writeFile(join(two, 'data.csv'), big.replace('row 59000 ', 'row 59000 second '))
    const refused = await cli(two, ['push'], as('a2'))
    expect(refused.code).toBe(1)
    expect(refused.output).toContain('is borrowed whole')
    const pulled = await cli(two, ['pull'], as('a2'))
    expect(pulled.code, pulled.output).toBe(0)
    expect(pulled.output).toContain('merged data.csv: your changes are on top of the server')
    await ok(two, ['push', '-m', 'second'], 'a2')
    const both = big.replace('row 10 ', 'row 10 first ').replace('row 59000 ', 'row 59000 second ')
    expect(await read(two, 'data.csv')).toBe(both)
    const three = await cloned(repo, 'a1')
    expect(await read(three, 'data.csv')).toBe(both)
  }, 60_000)

  test('a small edit to a file goes as its changes, and every clone reads the whole file', async () => {
    const original = Array.from({ length: 300 }, (_, i) => `line ${i} of a source file\n`).join('')
    const repo = await Repo.create({ 'src.txt': original })
    const wc = await cloned(repo)
    const edited = original.replace('line 150 of', 'line one hundred fifty of')
    await writeFile(join(wc, 'src.txt'), edited)
    await ok(wc, ['push'])
    const hash = (await repo.send('admin', 'version', { version: 2 })).body.files['src.txt']
    expect(hash).toBe(createHash('sha256').update(edited).digest('hex'))
    expect((await repo.target.stored(repo.name, hash))!.encoding).toBe('delta')
    const other = await cloned(repo, 'a2')
    expect(await read(other, 'src.txt')).toBe(edited)
  })

  test('git-export commits and tags the version in Git, and a Git checkout becomes a repository with its .gitignore', async () => {
    const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'x', GIT_AUTHOR_EMAIL: 'x@x', GIT_COMMITTER_NAME: 'x', GIT_COMMITTER_EMAIL: 'x@x' } })
    // A Git checkout, with a build output that .gitignore keeps out.
    const src = await dir()
    git(src, 'init', '-q')
    await writeFile(join(src, '.gitignore'), 'dist/\n')
    await writeFile(join(src, 'a.txt'), 'a\n')
    await mkdir(join(src, 'dist'))
    await writeFile(join(src, 'dist', 'out.js'), 'built\n')
    git(src, 'add', '-A')
    git(src, 'commit', '-q', '-m', 'start')
    const repo = new Repo()
    const init = await cli(src, ['init', url(repo)], { ...as('a1') })
    expect(init.code, init.output).toBe(0)
    expect(Object.keys((await repo.send('admin', 'version', { version: 1 })).body.files).sort()).toEqual(['.gitignore', 'a.txt'])
    // An agent's change, then exported back to the same Git checkout.
    const wc = await cloned(repo, 'a2')
    await writeFile(join(wc, 'a.txt'), 'a\nfrom an agent\n')
    await ok(wc, ['push', '-m', 'agent change'], 'a2')
    await ok(src, ['pull'], 'a1')
    const out = await ok(src, ['git-export'], 'a1')
    expect(out).toContain('committed main v2 to git')
    expect(git(src, 'log', '-1', '--format=%s|%an')).toBe('main v2: agent change|agent-2\n')
    expect(git(src, 'tag', '--list')).toContain('borrow/main/v2')
    expect(git(src, 'status', '--porcelain')).toBe('')
    expect(git(src, 'log', '-1', '--format=%(trailers:key=Borrow-Version,valueonly)')).toBe('2\n\n')
    expect(await ok(src, ['git-export'], 'a1')).toContain('git already has main v2')
    // The mirror goes to a remote branch, and only forward.
    const bare = await dir()
    git(bare, 'init', '-q', '--bare')
    git(src, 'remote', 'add', 'origin', bare)
    expect(await ok(src, ['git-export', '--push', 'origin/main'], 'a1')).toContain('pushed main v2 to origin/main')
    expect(git(bare, 'log', '-1', '--format=%s', 'main')).toBe('main v2: agent change\n')
    // A working copy with changes is not exported.
    await writeFile(join(src, 'a.txt'), 'local\n')
    expect((await cli(src, ['git-export'], as('a1'))).output).toContain('the working copy has changes')
    await ok(src, ['restore', 'a.txt'], 'a1')
    // Nor is one whose Git has commits of its own since the last export.
    await writeFile(join(src, 'notes.md'), 'by hand\n')
    git(src, 'add', 'notes.md')
    git(src, 'commit', '-q', '-m', 'by hand')
    await rm(join(src, 'notes.md'))
    await writeFile(join(wc, 'a.txt'), 'a\nfrom an agent\nagain\n')
    await ok(wc, ['push'], 'a2')
    await ok(src, ['pull'], 'a1')
    const refused = await cli(src, ['git-export'], as('a1'))
    expect(refused.code).toBe(1)
    expect(refused.output).toContain('Git has commits that did not come from borrow')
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
  test('the executable bit travels in .borrow-exec: clone keeps it, and a chmod pushed by one reaches another on pull', async () => {
    const src = await dir()
    await writeFile(join(src, 'run.sh'), '#!/bin/sh\necho hi\n')
    await chmod(join(src, 'run.sh'), 0o755)
    await writeFile(join(src, 'a.txt'), 'a\n')
    const repo = new Repo()
    await ok(src, ['init', url(repo)], 'admin')
    expect(await read(src, '.borrow-exec')).toBe('run.sh\n')
    const one = await cloned(repo, 'a1')
    const two = await cloned(repo, 'a2')
    expect((await stat(join(one, 'run.sh'))).mode & 0o100).toBe(0o100)
    expect((await stat(join(one, 'a.txt'))).mode & 0o100).toBe(0)
    await chmod(join(one, 'a.txt'), 0o755)
    await chmod(join(one, 'run.sh'), 0o644)
    expect(await ok(one, ['status'], 'a1')).toContain('M .borrow-exec')
    await ok(one, ['push', '-m', 'modes'], 'a1')
    await ok(two, ['pull'], 'a2')
    expect((await stat(join(two, 'a.txt'))).mode & 0o100).toBe(0o100)
    expect((await stat(join(two, 'run.sh'))).mode & 0o100).toBe(0)
    expect(await ok(two, ['status'], 'a2')).toContain('nothing changed')
  })

  test('init sends many small files in batches and a large file from disk, and a clone has them all', async () => {
    const src = await dir()
    for (let d = 0; d < 6; d++) {
      await mkdir(join(src, `pkg${d}`))
      for (let f = 0; f < 120; f++) await writeFile(join(src, `pkg${d}`, `f${f}.txt`), `module ${d}/${f}\n`)
    }
    const big = Buffer.alloc(3 * 1024 * 1024)
    for (let i = 0; i < big.length; i++) big[i] = (i * 2654435761) >>> 24
    await writeFile(join(src, 'big.bin'), big)
    const repo = new Repo()
    expect(await ok(src, ['init', url(repo)], 'admin')).toContain('with 721 files on main at v1')
    const wc = await cloned(repo, 'a2')
    expect(await read(wc, 'pkg5/f119.txt')).toBe('module 5/119\n')
    expect(createHash('sha256').update(await readFile(join(wc, 'big.bin'))).digest('hex')).toBe(createHash('sha256').update(big).digest('hex'))
    expect(await ok(wc, ['verify'], 'admin')).toContain('nothing is missing')
  }, 60_000)

  test('init uploads the directory except what .borrowignore leaves out (and ! takes back), and others can clone it', async () => {
    const src = await dir()
    await writeFile(join(src, 'a.txt'), 'a\n')
    await writeFile(join(src, '.borrowignore'), 'build/\n*.log\n!keep.log\n')
    await mkdir(join(src, 'build'))
    await writeFile(join(src, 'build', 'out.js'), 'x')
    await writeFile(join(src, 'debug.log'), 'x')
    await writeFile(join(src, 'keep.log'), 'kept\n')
    const repo = new Repo()
    expect(await ok(src, ['init', url(repo)], 'admin')).toContain('with 3 files on main at v1')
    const wc = await cloned(repo, 'a2')
    expect(await read(wc, 'a.txt')).toBe('a\n')
    expect(await read(wc, 'keep.log')).toBe('kept\n')
    await expect(read(wc, 'debug.log')).rejects.toThrow()
    await expect(read(wc, 'build/out.js')).rejects.toThrow()
  })

  test('without BORROW_NAME, commands go by the login name, which the version records', async () => {
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    const home = await dir()
    expect((await cli(home, ['clone', url(repo), 'wc'], { USER: 'someone' })).code).toBe(0)
    await writeFile(join(home, 'wc', 'a.txt'), 'b\n')
    expect((await cli(join(home, 'wc'), ['push'], { USER: 'someone' })).code).toBe(0)
    expect((await repo.send('admin', 'version', { version: 2 })).body.agent).toBe('someone')
  })
})

describe('transport', () => {
  test('a push of many files and a clone of them go through, all in one go', async () => {
    const files: Record<string, string> = {}
    for (let i = 0; i < 150; i++) files[`f/${i}.txt`] = `file ${i}\n`
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    const wc = await cloned(repo)
    await mkdir(join(wc, 'f'))
    for (const [p, text] of Object.entries(files)) await writeFile(join(wc, p), text)
    expect(await ok(wc, ['push', '-m', 'many'])).toContain('v1 -> v2')
    const other = await cloned(repo, 'a2')
    for (const [p, text] of Object.entries(files)) expect(await read(other, p)).toBe(text)
  })

  test('over HTTPS, the command trusts SSL_CERT_FILE and refuses a certificate it does not trust', async () => {
    const d = await dir()
    // A certificate authority of the test's own, and a certificate for localhost that it signed.
    const ca = join(d, 'ca.pem')
    const key = join(d, 'key.pem')
    const cert = join(d, 'cert.pem')
    const run = (args: string[]) => execFileSync('openssl', args, { cwd: d, stdio: 'ignore' })
    run(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', ca, '-days', '1', '-subj', '/CN=borrow test CA', '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign'])
    run(['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', 'leaf.csr', '-subj', '/CN=localhost'])
    await writeFile(join(d, 'leaf.ext'), 'subjectAltName=DNS:localhost,IP:127.0.0.1\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n')
    run(['x509', '-req', '-in', 'leaf.csr', '-CA', ca, '-CAkey', 'ca.key', '-CAcreateserial', '-out', cert, '-days', '1', '-extfile', 'leaf.ext'])
    // Ends TLS and passes the bytes on to the plain server, WebSocket upgrades included.
    const backend = new URL(inject('borrowUrl'))
    const tls = createServer({ key: await readFile(key), cert: await readFile(cert) }, (socket) => {
      const up = connect(Number(backend.port), backend.hostname)
      socket.pipe(up).pipe(socket)
      socket.on('error', () => up.destroy())
      up.on('error', () => socket.destroy())
    })
    await new Promise<void>((ok) => tls.listen(0, '127.0.0.1', ok))
    cleanup.push(() => new Promise((ok) => tls.close(ok)))
    const port = (tls.address() as { port: number }).port
    const repo = await Repo.create({ 'a.txt': 'a\n' })
    const secure = `https://localhost:${port}${repo.path}`
    const env = { ...as('a1'), SSL_CERT_FILE: ca }
    const cl = await cli(d, ['clone', secure, 'wc'], env)
    expect(cl.code, cl.output).toBe(0)
    await writeFile(join(d, 'wc', 'a.txt'), 'b\n')
    const pushed = await cli(join(d, 'wc'), ['push'], env)
    expect(pushed.output).toContain('v1 -> v2')
    const refused = await cli(d, ['clone', secure, 'wc2'], { ...as('a1'), SSL_CERT_FILE: join(d, 'missing.pem') })
    expect(refused.code).not.toBe(0)
    const untrusted = await cli(d, ['clone', secure, 'wc3'], as('a1'))
    expect(untrusted.code).not.toBe(0)
  })
})
