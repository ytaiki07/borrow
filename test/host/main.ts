// The tests' entry point on workerd: hands each request to the server (see host.ts). Every
// repository is one Durable Object (`Repo`); contents are in the R2 bucket.
import { drive, envBytes, respond, utf8, type Env } from './host.ts'

export { Repo } from './durable.ts'

// MAX_OBJECT_BYTES as the server reads it (8 MiB when not set or not a number).
const maxObjectBytes = (env: Env) => {
  const n = Number(env.MAX_OBJECT_BYTES)
  return env.MAX_OBJECT_BYTES && Number.isSafeInteger(n) && n > 0 ? n : 8 * 1024 * 1024
}

// The request's body, read until it is longer than `max`: a body without a Content-Length (or
// with a false one) is never held whole, and the server sees that it is too large.
async function bodyUpTo(request: Request, max: number): Promise<Uint8Array> {
  if (!request.body) return new Uint8Array()
  const reader = request.body.getReader()
  const parts: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    parts.push(value)
    size += value.length
    if (size > max) {
      await reader.cancel()
      break
    }
  }
  const out = new Uint8Array(size)
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const seen = {
      method: request.method,
      path: new URL(request.url).pathname,
      headers: Object.fromEntries(request.headers),
      upgrade: request.headers.get('upgrade'),
      contentLength: request.headers.get('content-length'),
    }
    const io = { bucket: env.OBJECTS, body: () => bodyUpTo(request, maxObjectBytes(env)) }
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
