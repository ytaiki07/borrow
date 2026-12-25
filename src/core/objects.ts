export interface StoredObject {
  size: number
  uploaded: number
  encoding: string | null
}

export interface Bucket {
  head(key: string): Promise<StoredObject | null>
  get(key: string): Promise<{ bytes: Uint8Array; encoding: string | null } | null>
  put(key: string, bytes: Uint8Array, encoding: string | null): Promise<void>
  list(prefix: string, cursor?: string): Promise<{ objects: (StoredObject & { key: string })[]; cursor?: string }>
  delete(keys: string[]): Promise<void>
}

export type Files = Record<string, string>

export const MAX_LINE_BYTES = 1 << 20
const BINARY_PROBE = 8000
const GZIP = 'gzip'

const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('')

export async function sha256(data: Uint8Array | string): Promise<string> {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data
  return hex(await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>))
}

export const isHash = (s: string) => /^[0-9a-f]{64}$/.test(s)

export const isRepoName = (s: string) => /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/.test(s)

async function through(data: Uint8Array, stream: CompressionStream | DecompressionStream): Promise<Uint8Array> {
  return new Uint8Array(await new Response(new Blob([data]).stream().pipeThrough(stream)).arrayBuffer())
}

export class CorruptObjectError extends Error {}

export class Store {
  constructor(
    private readonly bucket: Bucket,
    readonly repo: string,
  ) {
    if (!isRepoName(repo)) throw new Error(`not a repository name: ${repo}`)
  }

  get prefix() {
    return `${this.repo}/`
  }

  private key(hash: string) {
    return `${this.prefix}${hash}`
  }

  async has(hash: string): Promise<boolean> {
    return (await this.bucket.head(this.key(hash))) !== null
  }

  async put(data: Uint8Array, hash?: string): Promise<string> {
    const h = hash ?? (await sha256(data))
    if (await this.has(h)) return h
    const packed = await through(data, new CompressionStream(GZIP))
    if (packed.length < data.length) await this.bucket.put(this.key(h), packed, GZIP)
    else await this.bucket.put(this.key(h), data, null)
    return h
  }

  async get(hash: string): Promise<Uint8Array | null> {
    const obj = await this.bucket.get(this.key(hash))
    if (!obj) return null
    const data = obj.encoding === GZIP ? await through(obj.bytes, new DecompressionStream(GZIP)) : obj.bytes
    if ((await sha256(data)) !== hash) throw new CorruptObjectError(`object ${hash} does not match its hash`)
    return data
  }

  async *list(): AsyncGenerator<{ hash: string; uploaded: number; size: number }> {
    let cursor: string | undefined
    do {
      const page = await this.bucket.list(this.prefix, cursor)
      for (const o of page.objects) yield { hash: o.key.slice(this.prefix.length), uploaded: o.uploaded, size: o.size }
      cursor = page.cursor
    } while (cursor)
  }

  async delete(hashes: string[]) {
    for (let i = 0; i < hashes.length; i += 1000) await this.bucket.delete(hashes.slice(i, i + 1000).map((h) => this.key(h)))
  }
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
