import { cloudflareTest } from '@cloudflare/vitest-plugin'
import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

const TOKENS = JSON.stringify({
  admin: { role: 'admin', name: 'admin' },
  a1: { role: 'agent', name: 'agent-1' },
  a2: { role: 'agent', name: 'agent-2' },
  ci: { role: 'checker', name: 'ci' },
})

const targetOf = (name: 'workers' | 'net') => ({ alias: { '#target': resolve(import.meta.dirname, `test/targets/${name}.ts`) } })

const workers = (timing: { LEASE_MS: string; MAX_BORROW_MS: string }) =>
  cloudflareTest({ wrangler: { configPath: './test/host/wrangler.jsonc' }, miniflare: { bindings: { TOKENS, ...timing } } })

const normal = workers({ LEASE_MS: '600000', MAX_BORROW_MS: '6000000' })

const net = (name: string, include: string[], exclude: string[] = []) => ({
  resolve: targetOf('net'),
  test: {
    name,
    include,
    exclude,
    environment: 'node',
    globalSetup: ['test/net-global-setup.ts'],
    setupFiles: ['test/setup.ts'],
    testTimeout: 20_000,
  },
})

export default defineConfig({
  test: {
    projects: [
      { plugins: [normal], resolve: targetOf('workers'), test: { name: 'unit', include: ['test/**/*.test.ts'], exclude: ['test/net/**'], setupFiles: ['test/setup.ts'] } },
      {
        plugins: [normal],
        resolve: targetOf('workers'),
        test: { name: 'e2e', include: ['e2e/**/*.test.ts'], exclude: ['e2e/timing/**', 'e2e/net/**'], setupFiles: ['test/setup.ts'] },
      },
      {
        plugins: [workers({ LEASE_MS: '400', MAX_BORROW_MS: '1200' })],
        resolve: targetOf('workers'),
        test: { name: 'e2e-timing', include: ['e2e/timing/**/*.test.ts'], setupFiles: ['test/setup.ts'] },
      },
      net('unit-net', ['test/api.test.ts', 'test/net/**/*.test.ts']),
      net('e2e-net', ['e2e/**/*.test.ts'], ['e2e/timing/**']),
    ],
  },
})
