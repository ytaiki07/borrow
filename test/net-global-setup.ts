import type { TestProject } from 'vitest/node'

import { compile, SERVER, start, tempDir } from './net/server.ts'

// Builds the tests' host as a network server once, and starts it for the tests that share it.
export default async function setup(project: TestProject) {
  await compile(SERVER)
  const dir = await tempDir()
  const server = await start(dir.path)
  project.provide('borrowUrl', server.url)
  project.provide('borrowData', server.data)
  return async () => {
    await server.stop()
    await dir.remove()
  }
}
