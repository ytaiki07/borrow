import { cloudflareTest } from '@cloudflare/vitest-plugin'
import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

const TOKENS = JSON.stringify({
  admin: { role: 'admin', name: 'admin' },
  a1: { role: 'agent', name: 'agent-1' },
  a2: { role: 'agent', name: 'agent-2' },
  ci: { role: 'checker', name: 'ci' },
})

const targetOf = (name: 'workers' | 'vm') => ({ alias: { '#target': resolve(import.meta.dirname, `test/targets/${name}.ts`) } })

const workers = (timing: { LEASE_MS: string; MAX_BORROW_MS: string }) =>
  cloudflareTest({ wrangler: { configPath: './wrangler.jsonc' }, miniflare: { bindings: { TOKENS, ...timing } } })

const normal = workers({ LEASE_MS: '600000', MAX_BORROW_MS: '6000000' })

const vm = (name: string, include: string[], exclude: string[] = []) => ({
  resolve: targetOf('vm'),
  test: {
    name,
    include,
    exclude,
    environment: 'node',
    globalSetup: ['test/vm-global-setup.ts'],
    setupFiles: ['test/setup.ts'],
    testTimeout: 20_000,
  },
})

export default defineConfig({
  test: {
    projects: [
      { plugins: [normal], resolve: targetOf('workers'), test: { name: 'unit', include: ['test/**/*.test.ts'], exclude: ['test/vm/**'], setupFiles: ['test/setup.ts'] } },
      {
        plugins: [normal],
        resolve: targetOf('workers'),
        test: { name: 'e2e', include: ['e2e/**/*.test.ts'], exclude: ['e2e/timing/**', 'e2e/vm/**'], setupFiles: ['test/setup.ts'] },
      },
      {
        plugins: [workers({ LEASE_MS: '400', MAX_BORROW_MS: '1200' })],
        resolve: targetOf('workers'),
        test: { name: 'e2e-timing', include: ['e2e/timing/**/*.test.ts'], setupFiles: ['test/setup.ts'] },
      },
      vm('unit-vm', ['test/api.test.ts', 'test/vm/**/*.test.ts']),
      vm('e2e-vm', ['e2e/**/*.test.ts'], ['e2e/timing/**']),
    ],
  },
})
