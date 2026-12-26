import type { Caller, Role } from './host.ts'
import { isHash, isRepoName, sha256, Store, type Bucket } from './objects.ts'

const ROLES: Role[] = ['agent', 'checker', 'admin']

export type Tokens = ReadonlyMap<string, Caller>

export class TokensError extends Error {}

export function parseTokens(raw: string): Tokens {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new TokensError('tokens must be a JSON object')
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new TokensError('tokens must be a JSON object')
  const out = new Map<string, Caller>()
  for (const [token, v] of Object.entries(parsed)) {
    const c = v as Partial<Caller> | null
    if (token === '') throw new TokensError('a token must not be empty')
    if (!c || typeof c !== 'object' || !ROLES.includes(c.role as Role) || typeof c.name !== 'string' || c.name === '')
      throw new TokensError(`the entry of a token must be { role: ${ROLES.join(' | ')}, name }`)
    out.set(token, { role: c.role as Role, name: c.name })
  }
  return out
}

export const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

export type Routed = { response: Response } | { repository: string; caller: Caller }

function authenticate(request: Request, tokens: Tokens): Caller | null {
  const m = /^Bearer (.+)$/.exec(request.headers.get('authorization') ?? '')
  return (m && tokens.get(m[1]!)) || null
}

async function objects(request: Request, store: Store, hash: string, maxBytes: number): Promise<Response> {
  if (!isHash(hash)) return json(400, { reason: 'bad-hash' })
  if (request.method === 'PUT') {
    if (Number(request.headers.get('content-length') ?? 0) > maxBytes) return json(413, { reason: 'too-large' })
    const data = new Uint8Array(await request.arrayBuffer())
    if (data.length > maxBytes) return json(413, { reason: 'too-large' })
    if ((await sha256(data)) !== hash) return json(400, { reason: 'hash-mismatch' })
    await store.put(data, hash)
    return json(200, { hash })
  }
  if (request.method === 'GET') {
    const data = await store.get(hash)
    return data
      ? new Response(data, { headers: { 'cache-control': 'private, max-age=31536000, immutable' } })
      : json(404, { reason: 'no-such-object' })
  }
  return json(405, { reason: 'method-not-allowed' })
}

export async function route(request: Request, tokens: Tokens, bucket: Bucket, maxObjectBytes: number): Promise<Routed> {
  const url = new URL(request.url)
  if (url.pathname === '/healthz') return { response: json(200, { ok: true }) }
  const caller = authenticate(request, tokens)
  if (!caller) return { response: json(401, { reason: 'unauthenticated' }) }
  const [head, name, ...rest] = url.pathname.split('/').filter(Boolean)
  if (head !== 'repos' || !name || !isRepoName(name)) return { response: json(404, { reason: 'no-such-route' }) }
  if (rest.length === 2 && rest[0] === 'objects') return { response: await objects(request, new Store(bucket, name), rest[1]!, maxObjectBytes) }
  if (rest.length > 0) return { response: json(404, { reason: 'no-such-route' }) }
  if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') return { response: json(426, { reason: 'websocket-required' }) }
  return { repository: name, caller }
}
