import { describe, expect, test } from 'vitest'

import { Repo, type Token } from '../test/client.ts'

// Integrations checked by the names they read and write (`symbols: true`; see
// blood/server/footprint.blood).

const api = 'export function total(items) {\n  return items.length\n}\n\nexport function label(x) {\n  return String(x)\n}\n'
const app = 'import { total } from "./api"\n\nexport function main() {\n  console.log("start")\n}\n'

const push = (repo: Repo, token: Token, task: string, base: number, edits: Record<string, string>, symbols = true) =>
  repo.integrate(token, task, base, edits, 'main', crypto.randomUUID(), { ...(symbols ? { symbols: true } : {}) })

describe('integrations checked by names (`symbols: true`)', () => {
  test('a new call to a function whose declaration changed after the base is refused, naming the function', async () => {
    const repo = await Repo.create({ 'api.ts': api, 'app.ts': app })
    const base = await repo.version()
    // t1 changes what total takes; the lines t2 changes are in another file.
    expect((await push(repo, 'a1', 't1', base, { 'api.ts': api.replace('total(items)', 'total(items, tax)') })).body.status).toBe('integrated')
    const r = await push(repo, 'a2', 't2', base, { 'app.ts': app.replace('console.log("start")', 'console.log(total([1, 2]))') })
    expect(r.body).toEqual({ status: 'rejected', reason: 'symbol-changed', detail: { pointer: 'main', version: base + 1, symbols: ['total'] } })
    // Made again on the new version, it goes in.
    const again = await push(repo, 'a2', 't2', base + 1, { 'app.ts': app.replace('console.log("start")', 'console.log(total([1, 2], 0))') })
    expect(again.body.status).toBe('integrated')
  })

  test('changing a declaration is refused when a version after the base added a call to it', async () => {
    const repo = await Repo.create({ 'api.ts': api, 'app.ts': app })
    const base = await repo.version()
    expect((await push(repo, 'a2', 't2', base, { 'app.ts': app.replace('console.log("start")', 'console.log(total([1]))') })).body.status).toBe('integrated')
    const r = await push(repo, 'a1', 't1', base, { 'api.ts': api.replace('total(items)', 'total(items, tax)') })
    expect(r.body.reason).toBe('symbol-changed')
    expect(r.body.detail.symbols).toEqual(['total'])
  })

  test('changes that share no names go in together from the same base', async () => {
    const repo = await Repo.create({ 'api.ts': api, 'app.ts': app })
    const base = await repo.version()
    expect((await push(repo, 'a1', 't1', base, { 'api.ts': api.replace('label(x)', 'label(x, unit)') })).body.status).toBe('integrated')
    const r = await push(repo, 'a2', 't2', base, { 'app.ts': app.replace('console.log("start")', 'console.log(total([1]))') })
    expect(r.body.status).toBe('integrated')
  })

  test('a change to a function body is not a change to its name', async () => {
    const repo = await Repo.create({ 'api.ts': api, 'app.ts': app })
    const base = await repo.version()
    expect((await push(repo, 'a1', 't1', base, { 'api.ts': api.replace('return items.length', 'return items.length + 0') })).body.status).toBe('integrated')
    expect((await push(repo, 'a2', 't2', base, { 'app.ts': app.replace('console.log("start")', 'console.log(total([1]))') })).body.status).toBe('integrated')
  })

  test('without `symbols`, the same pair goes in, as text alone allows', async () => {
    const repo = await Repo.create({ 'api.ts': api, 'app.ts': app })
    const base = await repo.version()
    await push(repo, 'a1', 't1', base, { 'api.ts': api.replace('total(items)', 'total(items, tax)') }, false)
    expect((await push(repo, 'a2', 't2', base, { 'app.ts': app.replace('console.log("start")', 'console.log(total([1, 2]))') }, false)).body.status).toBe('integrated')
  })

  test('a refused integration leaves nothing behind, and others can change the same lines', async () => {
    const repo = await Repo.create({ 'api.ts': api, 'app.ts': app })
    const base = await repo.version()
    await push(repo, 'a1', 't1', base, { 'api.ts': api.replace('total(items)', 'total(items, tax)') })
    expect((await push(repo, 'a2', 't2', base, { 'app.ts': app.replace('console.log("start")', 'console.log(total([1, 2]))') })).body.reason).toBe('symbol-changed')
    expect((await repo.send('a2', 'task', { task: 't2' })).body.pending).toEqual([])
    expect((await push(repo, 'a1', 't1', base + 1, { 'app.ts': app.replace('console.log("start")', 'console.log("go")') })).body.status).toBe('integrated')
  })

  test('declarations in several languages are found, and dotted names declare their last part', async () => {
    const repo = await Repo.create({
      'm.py': 'def area(w, h):\n    return w * h\n\nclass Shape:\n    def scale(self, k):\n        return k\n',
      'm.blood': 'pub fn Outcome.rejected(reason: str) -> Outcome {\n    x\n}\n',
      'use.txt': 'nothing yet\n',
    })
    const base = await repo.version()
    for (const [t, edit] of [
      ['t1', { 'm.py': 'def area(w, h, d):\n    return w * h\n\nclass Shape:\n    def scale(self, k):\n        return k\n' }],
      ['t2', { 'm.py': 'def area(w, h):\n    return w * h\n\nclass Shape:\n    def scale(self, k, j):\n        return k\n' }],
      ['t3', { 'm.blood': 'pub fn Outcome.rejected(reason: str, detail: str) -> Outcome {\n    x\n}\n' }],
    ] as const) {
      expect((await push(repo, 'a1', t, base, edit, false)).body.status).toBe('integrated')
    }
    const r = await push(repo, 'a2', 'u', base, { 'use.txt': 'area(1, 2) and s.scale(3) and Outcome.rejected("x")\n' })
    expect(r.body.reason).toBe('symbol-changed')
    expect(r.body.detail).toEqual({ pointer: 'main', version: base + 1, symbols: ['area'] })
    const later = await push(repo, 'a2', 'u', base + 1, { 'use.txt': 'area(1, 2, 3) and s.scale(3) and Outcome.rejected("x")\n' })
    expect(later.body.detail.symbols).toEqual(['scale'])
    const last = await push(repo, 'a2', 'u', base + 2, { 'use.txt': 'area(1, 2, 3) and s.scale(3, 4) and Outcome.rejected("x")\n' })
    expect(last.body.detail.symbols).toEqual(['rejected'])
  })

  test('a local `const` inside a function body does not count as a declaration', async () => {
    const repo = await Repo.create({ 'a.ts': 'export function f() {\n  const items = 1\n  return items\n}\n', 'b.ts': 'x\n' })
    const base = await repo.version()
    await push(repo, 'a1', 't1', base, { 'a.ts': 'export function f() {\n  const items = 2\n  return items\n}\n' })
    expect((await push(repo, 'a2', 't2', base, { 'b.ts': 'items\n' })).body.status).toBe('integrated')
  })

  test('a task watching a name hears when another integration writes it, and the answer lists writes since its base', async () => {
    const repo = await Repo.create({ 'api.ts': api, 'app.ts': app })
    const base = await repo.version()
    const a2 = await repo.connection('a2')
    const w = await repo.send('a2', 'watch', { task: 't2', pointer: 'main', base, names: ['total', 'label'] })
    expect(w.body).toMatchObject({ watching: 2, changed: [], reserved: [] })
    await push(repo, 'a1', 't1', base, { 'api.ts': api.replace('total(items)', 'total(items, tax)') })
    expect(await a2.next((e) => e.event === 'symbol-changed')).toEqual({ event: 'symbol-changed', task: 't2', pointer: 'main', version: base + 1, symbols: ['total'] })
    // Watching again from the old base says what was written meanwhile.
    expect((await repo.send('a2', 'watch', { task: 't2', pointer: 'main', base, names: ['total'] })).body).toMatchObject({ watching: 1, changed: [{ version: base + 1, symbols: ['total'] }], reserved: [] })
  })

  test('watches end when the task integrates or sends unwatch, and bad names are refused', async () => {
    const repo = await Repo.create({ 'api.ts': api, 'app.ts': app })
    const base = await repo.version()
    expect((await repo.send('a2', 'watch', { task: 't2', pointer: 'main', base, names: ['a b'] })).body.reason).toBe('bad-name')
    expect((await repo.send('a2', 'watch', { task: 't2', pointer: 'main', base, names: 'total' })).body.reason).toBe('bad-names')
    await repo.send('a2', 'watch', { task: 't2', pointer: 'main', base, names: ['total'] })
    await repo.send('a2', 'unwatch', { task: 't2' })
    // Nobody watches now, so this integration tells no one; a later watch starts afresh.
    await push(repo, 'a1', 't1', base, { 'api.ts': api.replace('total(items)', 'total(items, tax)') })
    expect((await repo.send('a2', 'watch', { task: 't2', pointer: 'main', base: base + 1, names: ['total'] })).body).toMatchObject({ watching: 1, changed: [], reserved: [] })
  })

  test('a write watch reserves names: calls made meanwhile wait their turn, and the refactoring goes in first', async () => {
    const repo = await Repo.create({ 'api.ts': api, 'app.ts': app })
    const base = await repo.version()
    expect((await repo.send('a1', 'watch', { task: 't1', pointer: 'main', base, names: ['total'], write: true })).body).toMatchObject({ watching: 1, changed: [], reserved: [] })
    // Another task cannot reserve the same name, and a read watch hears that it is reserved.
    const busy = await repo.send('a1', 'watch', { task: 't3', pointer: 'main', base, names: ['total'], write: true })
    expect([busy.status, busy.body.reason, busy.body.detail]).toEqual([409, 'busy', { name: 'total', task: 't1' }])
    expect((await repo.send('a2', 'watch', { task: 't2', pointer: 'main', base, names: ['total', 'label'] })).body.reserved).toEqual(['total'])
    // A new call to total waits for the refactoring rather than making it stale.
    const call = await push(repo, 'a2', 't2', base, { 'app.ts': app.replace('console.log("start")', 'console.log(total([1]))') })
    expect(call.body).toEqual({ status: 'rejected', reason: 'symbol-reserved', detail: { pointer: 'main', task: 't1', symbols: ['total'] } })
    // Changes that do not touch total still go in.
    expect((await push(repo, 'a1', 't3', base, { 'api.ts': api.replace('label(x)', 'label(x, unit)') })).body.status).toBe('integrated')
    expect((await push(repo, 'a1', 't1', base, { 'api.ts': api.replace('total(items)', 'total(items, tax)') })).body.status).toBe('integrated')
    // The reservation ended with the integration; the call is made again on top of it.
    expect((await push(repo, 'a2', 't2', base + 2, { 'app.ts': app.replace('console.log("start")', 'console.log(total([1], 0))') })).body.status).toBe('integrated')
  })

  test('a refactoring sent with rewrites carries the calls made at the same time across, in either order', async () => {
    const repo = await Repo.create({ 'api.ts': api, 'app.ts': app, 'more.ts': 'x\n' })
    const base = await repo.version()
    const rewrites = [{ from: 'total(items)', to: 'total(items, 0)' }]
    const refactor = { 'api.ts': api.replace('total(items)', 'total(items, 0)') }
    // A call made before the refactoring lands is rewritten by it.
    expect((await push(repo, 'a2', 't2', base, { 'app.ts': app.replace('console.log("start")', 'console.log(total(items))') })).body.status).toBe('integrated')
    const r = await repo.integrate('a1', 't1', base, refactor, 'main', crypto.randomUUID(), { symbols: true, rewrites })
    expect(r.body.status).toBe('integrated')
    expect(await repo.file('app.ts')).toBe(app.replace('console.log("start")', 'console.log(total(items, 0))'))
    // A call made from before the refactoring, landing after it, is rewritten too.
    const late = await push(repo, 'a2', 't2', base + 1, { 'more.ts': 'total(items)\n' })
    expect(late.body.status).toBe('integrated')
    expect(await repo.file('more.ts')).toBe('total(items, 0)\n')
    // A use the rewrites do not cover is still refused.
    expect((await push(repo, 'a2', 't2', base + 1, { 'other.ts': 'total(other)\n' })).body.reason).toBe('symbol-changed')
  })

  test('rewrites change only calls of the name itself, not a longer name or a method of another object', async () => {
    const lib = 'export function total(items) {\n  return items.length\n}\n'
    const use = 'import { total } from "./lib"\nconsole.log(total(items))\n'
    const refactor = { 'lib.ts': lib.replace('total(items)', 'total(items, tax)'), 'use.ts': use.replace('total(items))', 'total(items, 0))') }
    for (const rewrites of [undefined, [{ from: 'total(items)', to: 'total(items, 0)' }]]) {
      const repo = await Repo.create({ 'lib.ts': lib, 'use.ts': use, 'r1.ts': 'x\n', 'r2.ts': 'x\n' })
      const base = await repo.version()
      const r = await repo.integrate('a1', 't1', base, refactor, 'main', crypto.randomUUID(), { symbols: true, ...(rewrites ? { rewrites } : {}) })
      expect(r.body.status).toBe('integrated')
      // A longer name that ends with the old form is left as it was; the real call takes the new form.
      const sub = await push(repo, 'a2', 't2', base, { 'r1.ts': 'console.log(subtotal(items) + total(items))\n' })
      expect(sub.body.status).toBe('integrated')
      expect(await repo.file('r1.ts')).toBe('console.log(subtotal(items) + total(items, 0))\n')
      // A method of another object is not the refactored function: it is not rewritten, and since
      // it still reads the name, the integration is refused rather than changed silently.
      const member = await push(repo, 'a2', 't3', base, { 'r2.ts': 'console.log(cart.total(items) + total(items))\n' })
      expect(member.body.reason).toBe('symbol-changed')
      expect(await repo.file('r2.ts')).toBe('x\n')
    }
  })

  test('rewrites that would not end are refused', async () => {
    const repo = await Repo.create({ 'api.ts': api })
    const base = await repo.version()
    const r = await repo.integrate('a1', 't1', base, { 'api.ts': api + '\n' }, 'main', crypto.randomUUID(), { symbols: true, rewrites: [{ from: 'a', to: 'aa' }] })
    expect([r.status, r.body.reason]).toEqual([400, 'bad-rewrite'])
  })

  test('a refactoring\'s rewritten lines are applied again on the latest version, so a call line changed meanwhile does not refuse it', async () => {
    const use = 'console.log(total(items)) // one\nconst b = 2\n'
    const repo = await Repo.create({ 'api.ts': api, 'use.ts': use })
    const base = await repo.version()
    // Someone edits the very line the refactoring rewrites.
    expect((await push(repo, 'a2', 't2', base, { 'use.ts': use.replace('// one', '// first') })).body.status).toBe('integrated')
    const r = await repo.integrate('a1', 't1', base, { 'api.ts': api.replace('total(items)', 'total(items, 0)'), 'use.ts': use.replace('total(items)', 'total(items, 0)') }, 'main', crypto.randomUUID(), {
      symbols: true,
      rewrites: [{ from: 'total(items)', to: 'total(items, 0)' }],
    })
    expect(r.body.status).toBe('integrated')
    expect(await repo.file('use.ts')).toBe('console.log(total(items, 0)) // first\nconst b = 2\n')
    expect(await repo.file('api.ts')).toBe(api.replace('total(items)', 'total(items, 0)'))
  })

  test('gc drops footprints older than its grace, and an integration checked from before them is refused as old-base', async () => {
    const repo = await Repo.create({ 'api.ts': api, 'app.ts': app })
    const base = await repo.version()
    await push(repo, 'a1', 't1', base, { 'api.ts': api.replace('label(x)', 'label(x, unit)') })
    await push(repo, 'a1', 't1', base + 1, { 'api.ts': api.replace('label(x)', 'label(x, unit, k)') })
    expect((await repo.send('admin', 'gc', { graceMs: 0 })).status).toBe(200)
    const old = await push(repo, 'a2', 't2', base, { 'app.ts': app.replace('console.log("start")', 'console.log(1)') })
    expect(old.body).toEqual({ status: 'rejected', reason: 'old-base', detail: { pointer: 'main', base, oldest: base + 1 } })
    // From the newest version, or without the check, it goes in.
    expect((await push(repo, 'a2', 't2', base + 2, { 'app.ts': app.replace('console.log("start")', 'console.log(1)') })).body.status).toBe('integrated')
    expect((await push(repo, 'a2', 't2', base, { 'app.ts': app.replace('import', 'import /* x */') }, false)).body.status).toBe('integrated')
  })

  test('a declaration on the last line, with no newline after it, is found when it changes', async () => {
    const repo = await Repo.create({ 'a.ts': 'const x = 1\nexport function last(a) {}', 'b.ts': 'b\n' })
    const base = await repo.version()
    await push(repo, 'a1', 't1', base, { 'a.ts': 'const x = 1\nexport function last(a, b) {}' })
    expect((await push(repo, 'a2', 't2', base, { 'b.ts': 'last(1)\n' })).body.detail.symbols).toEqual(['last'])
  })

  test('the server works out a refactoring\'s rewrite from its diff, so a plain push carries calls made meanwhile', async () => {
    const use = 'const a = 1\nconsole.log(total(items))\n'
    const repo = await Repo.create({ 'api.ts': api, 'use.ts': use, 'new.ts': 'x\n' })
    const base = await repo.version()
    // A call added after the refactoring's base, in the old form.
    expect((await push(repo, 'a2', 't2', base, { 'new.ts': 'total(items)\n' })).body.status).toBe('integrated')
    // The refactoring changes the declaration and its call the same way, and sends no rewrites.
    const r = await push(repo, 'a1', 't1', base, { 'api.ts': api.replace('total(items)', 'total(items, 0)'), 'use.ts': use.replace('total(items)', 'total(items, 0)') })
    expect(r.body.status).toBe('integrated')
    expect(await repo.file('new.ts')).toBe('total(items, 0)\n')
    // With `infer: false`, the same refactoring is refused instead.
    const repo2 = await Repo.create({ 'api.ts': api, 'use.ts': use, 'new.ts': 'x\n' })
    const b2 = await repo2.version()
    await repo2.integrate('a2', 't2', b2, { 'new.ts': 'total(items)\n' }, 'main', crypto.randomUUID(), { symbols: true })
    const no = await repo2.integrate('a1', 't1', b2, { 'api.ts': api.replace('total(items)', 'total(items, 0)'), 'use.ts': use.replace('total(items)', 'total(items, 0)') }, 'main', crypto.randomUUID(), { symbols: true, infer: false })
    expect(no.body.reason).toBe('symbol-changed')
  })

  test('no rewrite is worked out when the calls changed in different ways', async () => {
    const use = 'console.log(total(items))\nconsole.log(total(items))\n'
    const repo = await Repo.create({ 'api.ts': api, 'use.ts': use, 'new.ts': 'x\n' })
    const base = await repo.version()
    await push(repo, 'a2', 't2', base, { 'new.ts': 'total(items)\n' })
    const r = await push(repo, 'a1', 't1', base, { 'api.ts': api.replace('total(items)', 'total(items, 0)'), 'use.ts': 'console.log(total(items, 0))\nconsole.log(total(items, 1))\n' })
    expect(r.body.reason).toBe('symbol-changed')
  })
})
