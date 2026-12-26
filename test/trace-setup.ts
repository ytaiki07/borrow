import { afterEach, expect } from 'vitest'

import { usedRepos } from './client.ts'
import { violation, type Entry } from './trace.ts'

// After each test, every repository it used must have kept the specification's safety properties
// (see test/trace.ts). Runs before test/setup.ts closes the connections.
afterEach(async () => {
  for (const repo of usedRepos.splice(0)) {
    const r = await repo.send('admin', 'log').catch(() => undefined)
    if (!r || r.status !== 200 || !Array.isArray(r.body)) continue
    const log = (r.body as { seq: number; at: number; kind: string; data: string | Record<string, any> }[]).map(
      (e): Entry => ({ ...e, data: typeof e.data === 'string' ? JSON.parse(e.data) : e.data }),
    )
    expect(violation(log), repo.path).toBeUndefined()
  }
})
