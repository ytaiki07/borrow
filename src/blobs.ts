export interface Env {
  REPO: DurableObjectNamespace
  OBJECTS: R2Bucket
  TOKENS: string
  LEASE_MS?: string
  MAX_BORROW_MS?: string
}

export type Files = Record<string, string>

export const MAX_LINE_BYTES = 1 << 20
const BINARY_PROBE = 8000

const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('')

export async function sha256(data: Uint8Array | string): Promise<string> {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data
  return hex(await crypto.subtle.digest('SHA-256', bytes))
}

export const isHash = (s: string) => /^[0-9a-f]{64}$/.test(s)

export async function putBytes(env: Env, data: Uint8Array): Promise<string> {
  const hash = await sha256(data)
  if (!(await env.OBJECTS.head(hash))) await env.OBJECTS.put(hash, data)
  return hash
}

export async function getBytes(env: Env, hash: string): Promise<Uint8Array | null> {
  const obj = await env.OBJECTS.get(hash)
  if (!obj) return null
  const data = new Uint8Array(await obj.arrayBuffer())
  if ((await sha256(data)) !== hash) throw new Error(`object ${hash} does not match its hash`)
  return data
}

export function asText(data: Uint8Array): string | null {
  if (data.length > MAX_LINE_BYTES || data.subarray(0, BINARY_PROBE).includes(0)) return null
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data)
  } catch {
    return null
  }
}

export async function treeHash(files: Files): Promise<string> {
  return sha256(JSON.stringify(Object.entries(files).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))))
}
