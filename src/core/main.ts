// The server's entry point, the same on Cloudflare Workers and on a VM (workerd serving
// wrangler.jsonc). Every repository is one Durable Object (`Repo`); contents are in the R2 bucket.
import type { Env } from './env.ts'
import { json, parseTokens, route, TokensError, type Tokens } from './http.ts'
import { r2Bucket } from './r2.ts'
import { readSettings, SettingsError, type Settings } from './settings.ts'

export { Repo } from './durable.ts'

function configure(env: Env): { tokens: Tokens; settings: Settings } {
  if (!env.TOKENS) throw new TokensError('TOKENS is not set')
  return { tokens: parseTokens(env.TOKENS), settings: readSettings((name) => env[name]) }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    let config: ReturnType<typeof configure>
    try {
      config = configure(env)
    } catch (e) {
      if (!(e instanceof TokensError || e instanceof SettingsError)) throw e
      console.error(JSON.stringify({ level: 'error', event: 'misconfigured', error: e.message }))
      return json(500, { reason: 'misconfigured', error: e.message })
    }
    const routed = await route(request, config.tokens, r2Bucket(env.OBJECTS), config.settings.maxObjectBytes)
    if ('response' in routed) return routed.response
    const stub = env.REPO.get(env.REPO.idFromName(routed.repository))
    const headers = new Headers(request.headers)
    headers.set('x-borrow-caller', JSON.stringify(routed.caller))
    headers.set('x-borrow-repo', routed.repository)
    return stub.fetch(new Request(request, { headers }))
  },
} satisfies ExportedHandler<Env>
