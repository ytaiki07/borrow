import type { Bucket } from '../core/objects.ts'

export function r2Bucket(r2: R2Bucket): Bucket {
  return {
    async head(key) {
      const o = await r2.head(key)
      return o && { size: o.size, uploaded: o.uploaded.getTime(), encoding: o.customMetadata?.encoding ?? null }
    },
    async get(key) {
      const o = await r2.get(key)
      return o && { bytes: new Uint8Array(await o.arrayBuffer()), encoding: o.customMetadata?.encoding ?? null }
    },
    async put(key, bytes, encoding) {
      await r2.put(key, bytes, encoding ? { customMetadata: { encoding } } : undefined)
    },
    async list(prefix, cursor) {
      const page = await r2.list({ prefix, cursor, include: ['customMetadata'] })
      return {
        objects: page.objects.map((o) => ({ key: o.key, size: o.size, uploaded: o.uploaded.getTime(), encoding: o.customMetadata?.encoding ?? null })),
        cursor: page.truncated ? page.cursor : undefined,
      }
    },
    async delete(keys) {
      if (keys.length > 0) await r2.delete(keys)
    },
  }
}
