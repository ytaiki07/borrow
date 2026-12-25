import { parseTokens, route } from '../core/http.ts'
import type { Env } from './env.ts'
import { r2Bucket } from './r2.ts'

export { Repo } from './repo.ts'

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const routed = await route(request, parseTokens(env.TOKENS || '{}'), r2Bucket(env.OBJECTS))
    if ('response' in routed) return routed.response
    const stub = env.REPO.get(env.REPO.idFromName(routed.repository))
    const headers = new Headers(request.headers)
    headers.set('x-borrow-caller', JSON.stringify(routed.caller))
    headers.set('x-borrow-repo', routed.repository)
    return stub.fetch(new Request(request, { headers }))
  },
} satisfies ExportedHandler<Env>
