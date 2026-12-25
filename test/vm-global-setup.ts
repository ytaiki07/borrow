import type { TestProject } from 'vitest/node'

import { start, tempDir } from './vm/server.ts'

export default async function setup(project: TestProject) {
  const dir = await tempDir()
  const server = await start(dir.path)
  project.provide('borrowUrl', server.url)
  project.provide('borrowData', server.data)
  return async () => {
    await server.stop()
    await dir.remove()
  }
}
