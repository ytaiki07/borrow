import { afterEach, describe, expect, test } from 'vitest'

import { netTarget } from '../targets/net.ts'
import { buildServer, start, tempDir } from './server.ts'

const cleanup: (() => Promise<unknown>)[] = []
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f()
})

async function dir() {
  const d = await tempDir()
  cleanup.push(() => d.remove())
  return d.path
}

async function server(data: string, opts: Parameters<typeof start>[1] = {}) {
  const s = await start(data, opts)
  cleanup.push(() => s.stop())
  return s
}

async function built(vars: Record<string, string>) {
  const b = await buildServer(vars)
  cleanup.push(() => b.remove())
  return b.path
}

const health = async (url: string) => {
  const r = await fetch(`${url}/healthz`)
  return { status: r.status, body: (await r.json()) as { reason?: string; error?: string } }
}

describe('a server whose settings are wrong', () => {
  test('without tokens, or with tokens that are not a map of token to role and name, answers that it is misconfigured', async () => {
    const none = await server(await dir(), { server: await built({ TOKENS: '' }) })
    expect(await health(none.url)).toEqual({ status: 500, body: { reason: 'misconfigured', error: 'TOKENS is not set' } })
    for (const bad of ['[]', 'nope', '{"t":{"role":"root","name":"x"}}', '{"t":{"role":"agent"}}', '{"":{"role":"agent","name":"x"}}']) {
      const s = await server(await dir(), { server: await built({ TOKENS: bad }) })
      expect((await health(s.url)).body.reason).toBe('misconfigured')
    }
  })

  test('with a setting it cannot use, answers that it is misconfigured', async () => {
    const s = await server(await dir(), { server: await built({ LEASE_MS: 'soon' }) })
    expect(await health(s.url)).toEqual({ status: 500, body: { reason: 'misconfigured', error: 'LEASE_MS must be a whole number, not "soon"' } })
  })

  test('with a limit on objects, refuses an object larger than it', async () => {
    const data = await dir()
    const s = await server(data, { server: await built({ MAX_OBJECT_BYTES: '1024' }) })
    const t = netTarget(s.url, data)
    const put = async (body: Uint8Array<ArrayBuffer>) => {
      const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', body))].map((b) => b.toString(16).padStart(2, '0')).join('')
      return (await t.request(`/repos/x/objects/${hash}`, { method: 'PUT', headers: { authorization: 'Bearer a1' }, body })).status
    }
    expect(await put(new Uint8Array(1025))).toBe(413)
    expect(await put(new Uint8Array(1024).fill(1))).toBe(200)
  })
})
