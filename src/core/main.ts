// The server's entry point, the same on Cloudflare Workers and on a VM (workerd serving
// wrangler.jsonc). Workers needs a JavaScript module here; everything it decides is Blood (see
// host.ts). Every repository is one Durable Object (`Repo`); contents are in the R2 bucket.
import { drive, envBytes, respond, utf8, type Env } from './host.ts'

export { Repo } from './durable.ts'

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const seen = {
      method: request.method,
      path: new URL(request.url).pathname,
      authorization: request.headers.get('authorization'),
      upgrade: request.headers.get('upgrade'),
      contentLength: request.headers.get('content-length'),
    }
    const io = { bucket: env.OBJECTS, body: async () => new Uint8Array(await request.arrayBuffer()) }
    const effects = await drive(io, [envBytes(env), utf8(JSON.stringify(seen))], (e, [v, r]) => e.bw_fetch(v!.ptr, v!.len, r!.ptr, r!.len))
    let response: Response | undefined
    for (const effect of effects) {
      const w = effect.what
      if (w.t === 'log') console.error(String(w.line))
      else if (w.t === 'respond') response = respond(effect)
      else if (w.t === 'forward') {
        const repo = String(w.repo)
        const headers = new Headers(request.headers)
        headers.set('x-borrow-caller', JSON.stringify(w.caller))
        headers.set('x-borrow-repo', repo)
        response = await env.REPO.get(env.REPO.idFromName(repo)).fetch(new Request(request, { headers }))
      }
    }
    if (!response) throw new Error('the server gave no response')
    return response
  },
} satisfies ExportedHandler<Env>
