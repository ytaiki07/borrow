import { randomUUID } from 'node:crypto'
import { mkdir, open, readdir, readFile, rename, stat, unlink } from 'node:fs/promises'
import { join } from 'node:path'

import { isHash, isRepoName, type Bucket, type StoredObject } from '../core/objects.ts'

const GZ = '.gz'

function split(key: string): { repo: string; hash: string } {
  const [repo, hash, ...rest] = key.split('/')
  if (rest.length > 0 || !repo || !hash || !isRepoName(repo) || !isHash(hash)) throw new Error(`not an object key: ${key}`)
  return { repo, hash }
}

const missing = (e: unknown) => (e as NodeJS.ErrnoException).code === 'ENOENT'

export function fsBucket(root: string): Bucket {
  const shard = (repo: string, hash: string) => join(root, repo, hash.slice(0, 2))
  const file = (repo: string, hash: string, encoding: string | null) => join(shard(repo, hash), hash + (encoding ? GZ : ''))

  async function find(key: string): Promise<{ path: string; encoding: string | null; size: number; uploaded: number } | null> {
    const { repo, hash } = split(key)
    for (const encoding of [null, 'gzip']) {
      const path = file(repo, hash, encoding)
      try {
        const s = await stat(path)
        return { path, encoding, size: s.size, uploaded: Math.floor(s.mtimeMs) }
      } catch (e) {
        if (!missing(e)) throw e
      }
    }
    return null
  }

  return {
    async head(key): Promise<StoredObject | null> {
      const f = await find(key)
      return f && { size: f.size, uploaded: f.uploaded, encoding: f.encoding }
    },
    async get(key) {
      const f = await find(key)
      if (!f) return null
      try {
        return { bytes: new Uint8Array(await readFile(f.path)), encoding: f.encoding }
      } catch (e) {
        if (missing(e)) return null
        throw e
      }
    },
    async put(key, bytes, encoding) {
      const { repo, hash } = split(key)
      const dir = shard(repo, hash)
      await mkdir(dir, { recursive: true })
      const tmp = join(dir, `.${hash}.${randomUUID()}.tmp`)
      const fh = await open(tmp, 'wx', 0o600)
      try {
        await fh.writeFile(bytes)
        await fh.sync()
      } finally {
        await fh.close()
      }
      await rename(tmp, file(repo, hash, encoding))
    },
    async list(prefix) {
      const repo = prefix.replace(/\/$/, '')
      if (!isRepoName(repo) || prefix !== `${repo}/`) throw new Error(`not a repository prefix: ${prefix}`)
      const objects: (StoredObject & { key: string })[] = []
      let shards: string[]
      try {
        shards = await readdir(join(root, repo))
      } catch (e) {
        if (missing(e)) return { objects }
        throw e
      }
      for (const s of shards) {
        for (const name of await readdir(join(root, repo, s))) {
          const encoding = name.endsWith(GZ) ? 'gzip' : null
          const hash = encoding ? name.slice(0, -GZ.length) : name
          if (!isHash(hash)) continue
          const st = await stat(join(root, repo, s, name))
          objects.push({ key: `${repo}/${hash}`, size: st.size, uploaded: Math.floor(st.mtimeMs), encoding })
        }
      }
      return { objects }
    },
    async delete(keys) {
      for (const key of keys) {
        const { repo, hash } = split(key)
        for (const encoding of [null, 'gzip']) await unlink(file(repo, hash, encoding)).catch((e) => (missing(e) ? undefined : Promise.reject(e)))
      }
    },
  }
}

