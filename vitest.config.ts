import { cloudflareTest } from '@cloudflare/vitest-plugin'
import { defineConfig } from 'vitest/config'

const TOKENS = JSON.stringify({
  admin: { role: 'admin', name: 'admin' },
  a1: { role: 'agent', name: 'agent-1' },
  a2: { role: 'agent', name: 'agent-2' },
  ci: { role: 'checker', name: 'ci' },
})

const workers = (timing: { LEASE_MS: string; MAX_BORROW_MS: string }) =>
  cloudflareTest({ wrangler: { configPath: './wrangler.jsonc' }, miniflare: { bindings: { TOKENS, ...timing } } })

const normal = workers({ LEASE_MS: '600000', MAX_BORROW_MS: '6000000' })

export default defineConfig({
  test: {
    projects: [
      { plugins: [normal], test: { name: 'unit', include: ['test/**/*.test.ts'], setupFiles: ['test/setup.ts'] } },
      { plugins: [normal], test: { name: 'e2e', include: ['e2e/**/*.test.ts'], exclude: ['e2e/timing/**'], setupFiles: ['test/setup.ts'] } },
      {
        plugins: [workers({ LEASE_MS: '400', MAX_BORROW_MS: '1200' })],
        test: { name: 'e2e-timing', include: ['e2e/timing/**/*.test.ts'], setupFiles: ['test/setup.ts'] },
      },
    ],
  },
})
