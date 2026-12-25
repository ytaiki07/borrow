import { isHash, isRepoName, sha256, Store, type Env } from './blobs.ts'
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

async function objects(request: Request, store: Store, hash: string): Promise<Response> {
  if (!isHash(hash)) return json(400, { reason: 'bad-hash' })
  if (request.method === 'PUT') {
    const data = new Uint8Array(await request.arrayBuffer())
    if ((await sha256(data)) !== hash) return json(400, { reason: 'hash-mismatch' })
    await store.put(data, hash)
    return json(200, { hash })
  }
  if (request.method === 'GET') {
    const data = await store.get(hash)
    return data ? new Response(data, { headers: { 'cache-control': 'private, max-age=31536000, immutable' } }) : json(404, { reason: 'no-such-object' })
  }
  return json(405, { reason: 'method-not-allowed' })
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const caller = authenticate(request, env)
    if (!caller) return json(401, { reason: 'unauthenticated' })
    const url = new URL(request.url)
    const [head, name, ...rest] = url.pathname.split('/').filter(Boolean)
    if (head !== 'repos' || !name || !isRepoName(name)) return json(404, { reason: 'no-such-route' })
    if (rest.length === 2 && rest[0] === 'objects') return objects(request, new Store(env.OBJECTS, name), rest[1]!)
    if (rest.length > 0) return json(404, { reason: 'no-such-route' })
    if (request.headers.get('upgrade') !== 'websocket') return json(426, { reason: 'websocket-required' })
    const stub = env.REPO.get(env.REPO.idFromName(name))
    const headers = new Headers(request.headers)
    headers.set('x-borrow-caller', JSON.stringify(caller))
    headers.set('x-borrow-repo', name)
    return stub.fetch(new Request(request, { headers }))
  },
} satisfies ExportedHandler<Env>
