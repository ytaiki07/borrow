import { Database } from 'bun:sqlite'
import { copyFile, mkdir, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'

import { isHash, isRepoName } from '../core/objects.ts'

export class BackupError extends Error {}

async function exists(path: string) {
  return stat(path).then(
    () => true,
    () => false,
  )
}

async function list(dir: string): Promise<string[]> {
  return readdir(dir).catch((e) => ((e as NodeJS.ErrnoException).code === 'ENOENT' ? [] : Promise.reject(e)))
}

export async function backup(data: string, dest: string): Promise<{ repositories: number; objects: number; copied: number }> {
  if (!(await exists(join(data, 'repos')))) throw new BackupError(`${data} is not a borrow data directory`)
  if (await exists(join(dest, 'lock.sqlite'))) throw new BackupError(`${dest} looks like a live data directory; back up into a fresh or earlier backup directory`)
  await mkdir(join(dest, 'repos'), { recursive: true, mode: 0o700 })
  let repositories = 0
  for (const file of await list(join(data, 'repos'))) {
    if (!file.endsWith('.sqlite') || !isRepoName(file.slice(0, -'.sqlite'.length))) continue
    const target = join(dest, 'repos', file)
    const tmp = `${target}.tmp`
    await Bun.file(tmp).delete().catch(() => {})
    const db = new Database(join(data, 'repos', file), { readonly: true })
    try {
      db.exec('PRAGMA busy_timeout = 5000')
      db.query('VACUUM INTO ?').run(tmp)
    } finally {
      db.close()
    }
    await Bun.write(target, Bun.file(tmp))
    await Bun.file(tmp).delete()
    repositories++
  }
  let objects = 0
  let copied = 0
  for (const repo of await list(join(data, 'objects'))) {
    if (!isRepoName(repo)) continue
    for (const shard of await list(join(data, 'objects', repo))) {
      const to = join(dest, 'objects', repo, shard)
      await mkdir(to, { recursive: true, mode: 0o700 })
      for (const name of await list(join(data, 'objects', repo, shard))) {
        if (!isHash(name.replace(/\.gz$/, ''))) continue
        objects++
        if (await exists(join(to, name))) continue
        await copyFile(join(data, 'objects', repo, shard, name), join(to, name))
        copied++
      }
    }
  }
  if (await exists(join(data, 'tokens.json'))) await copyFile(join(data, 'tokens.json'), join(dest, 'tokens.json'))
  return { repositories, objects, copied }
}
