import { readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'

import { vmTarget } from '../targets/vm.ts'
import { run, start, tempDir, TOKENS } from './server.ts'

const cleanup: (() => Promise<unknown>)[] = []
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f()
})

async function dir() {
  const d = await tempDir()
  cleanup.push(() => d.remove())
  return d.path
}

const serve = (data: string, env: Record<string, string>) => run(['serve'], { BORROW_DATA: data, BORROW_PORT: '0', BORROW_TOKENS: TOKENS, ...env })

describe('a server refuses to start', () => {
  test('on a data directory another server is using', async () => {
    const data = await dir()
    const first = await start(data)
    cleanup.push(() => first.stop())
    const second = await serve(data, {})
    expect(second.code).toBe(1)
    expect(second.output).toContain('another borrow server is using')
  })

  test('without tokens, or with tokens that are not a map of token to role and name', async () => {
    const data = await dir()
    expect((await serve(data, { BORROW_TOKENS: '' })).output).toContain('no tokens file')
    for (const bad of ['[]', 'nope', '{"t":{"role":"root","name":"x"}}', '{"t":{"role":"agent"}}', '{"":{"role":"agent","name":"x"}}']) {
      const r = await serve(data, { BORROW_TOKENS: bad })
      expect([r.code, r.output.includes('cannot-start')]).toEqual([1, true])
    }
    expect((await serve(data, { BORROW_TOKENS_FILE: join(data, 'x.json') })).output).toContain('not both')
  })

  test('with times, ports or TLS settings it cannot use', async () => {
    const data = await dir()
    for (const env of [
      { BORROW_LEASE_MS: '0' },
      { BORROW_LEASE_MS: '1.5' },
      { BORROW_MAX_BORROW_MS: 'soon' },
      { BORROW_GC_GRACE_MS: '-1' },
      { BORROW_PORT: '65536' },
      { BORROW_MAX_OBJECT_BYTES: '0' },
      { BORROW_TLS_CERT: '/x.pem' },
    ]) {
      const r = await serve(data, env)
      expect([Object.keys(env)[0], r.code, r.output.includes('cannot-start')]).toEqual([Object.keys(env)[0], 1, true])
    }
  })

  test('a grace of zero and a port of zero are allowed', async () => {
    const s = await start(await dir(), { BORROW_GC_GRACE_MS: '0' })
    cleanup.push(() => s.stop())
    expect(s.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
  })
})

describe('a running server', () => {
  test('keeps its tokens when the tokens file is changed into something it cannot read', async () => {
    const data = await dir()
    const file = join(data, 'tokens.json')
    await writeFile(file, TOKENS)
    const s = await start(data, { BORROW_TOKENS: '', BORROW_TOKENS_FILE: file })
    cleanup.push(() => s.stop())
    await writeFile(file, '{ broken')
    await new Promise((r) => setTimeout(r, 1200))
    const t = vmTarget(s.url, data)
    expect((await t.request('/repos/x', { headers: { authorization: 'Bearer a1' } })).status).toBe(426)
    expect(s.output()).toContain('"tokens-reload-failed"')
  })

  test('refuses an object larger than the limit', async () => {
    const data = await dir()
    const s = await start(data, { BORROW_MAX_OBJECT_BYTES: '1024' })
    cleanup.push(() => s.stop())
    const body = new Uint8Array(1025)
    const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', body))].map((b) => b.toString(16).padStart(2, '0')).join('')
    const t = vmTarget(s.url, data)
    expect((await t.request(`/repos/x/objects/${hash}`, { method: 'PUT', headers: { authorization: 'Bearer a1' }, body })).status).toBe(413)
  })
})

describe('managing tokens', () => {
  const token = (data: string, ...args: string[]) => run(['token', ...args], { BORROW_DATA: data })

  test('a token is added only with a known role, a plain name not already taken', async () => {
    const data = await dir()
    expect((await token(data, 'add', 'root', 'x')).code).toBe(1)
    expect((await token(data, 'add', 'agent', 'has space')).code).toBe(1)
    expect((await token(data, 'add', 'agent', 'x'.repeat(65))).code).toBe(1)
    expect((await token(data, 'add', 'agent', 'agent-1')).code).toBe(0)
    expect((await token(data, 'add', 'admin', 'agent-1')).output).toContain('already exists')
    expect((await token(data, 'revoke', 'nobody')).code).toBe(1)
    expect((await token(data, 'add')).code).toBe(2)
  })

  test('the tokens file is readable by its owner only, and a token is long and random', async () => {
    const data = await dir()
    const added = await token(data, 'add', 'agent', 'agent-1')
    const file = join(data, 'tokens.json')
    expect((await stat(file)).mode & 0o777).toBe(0o600)
    const [secret] = Object.keys(JSON.parse(await readFile(file, 'utf8')))
    expect(secret!.length).toBeGreaterThanOrEqual(43)
    expect(added.output.split('\n')[0]).toBe(secret)
    expect((await token(data, 'list')).output).not.toContain(secret)
  })
})

describe('a backup', () => {
  test('is refused into a live data directory or from something that is not one', async () => {
    const data = await dir()
    const live = await start(data)
    expect((await run(['backup', data], { BORROW_DATA: data })).output).toContain('looks like a live data directory')
    expect((await run(['backup', join(data, 'x')], { BORROW_DATA: await dir() })).output).toContain('is not a borrow data directory')
    await live.stop()
  })
})
