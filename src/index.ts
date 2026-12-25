import { getBytes, isHash, sha256, type Env } from './blobs.ts'
import type { Caller, Role } from './repo.ts'

export { Repo } from './repo.ts'

const ROLES: Role[] = ['agent', 'checker', 'admin']

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

function authenticate(request: Request, env: Env): Caller | null {
  const m = /^Bearer (.+)$/.exec(request.headers.get('authorization') ?? '')
  const tokens = JSON.parse(env.TOKENS || '{}') as Record<string, Caller>
  const caller = m ? tokens[m[1]!] : undefined
  return caller && ROLES.includes(caller.role) && typeof caller.name === 'string' ? caller : null
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const caller = authenticate(request, env)
    if (!caller) return json(401, { reason: 'unauthenticated' })
    const url = new URL(request.url)
    const [head, name, ...rest] = url.pathname.split('/').filter(Boolean)
    if (head === 'objects' && name && rest.length === 0) {
      if (!isHash(name)) return json(400, { reason: 'bad-hash' })
      if (request.method === 'PUT') {
        const data = new Uint8Array(await request.arrayBuffer())
        if ((await sha256(data)) !== name) return json(400, { reason: 'hash-mismatch' })
        if (!(await env.OBJECTS.head(name))) await env.OBJECTS.put(name, data)
        return json(200, { hash: name })
      }
      if (request.method === 'GET') {
        const data = await getBytes(env, name)
        return data ? new Response(data) : json(404, { reason: 'no-such-object' })
      }
      return json(405, { reason: 'method-not-allowed' })
    }
    if (head === 'repos' && name && rest.length === 0 && /^[A-Za-z0-9._-]+$/.test(name)) {
      if (request.headers.get('upgrade') !== 'websocket') return json(426, { reason: 'websocket-required' })
      const stub = env.REPO.get(env.REPO.idFromName(name))
      const headers = new Headers(request.headers)
      headers.set('x-borrow-caller', JSON.stringify(caller))
      return stub.fetch(new Request(request, { headers }))
    }
    return json(404, { reason: 'no-such-route' })
  },
} satisfies ExportedHandler<Env>
