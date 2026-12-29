import { cloudflareTest } from '@cloudflare/vitest-plugin'
import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

const targetOf = (name: 'workers' | 'net') => ({ alias: { '#target': resolve(import.meta.dirname, `test/targets/${name}.ts`) } })

const workers = (timing: { WATCH_MS?: string; GC_INTERVAL_MS?: string }) =>
  cloudflareTest({ wrangler: { configPath: './test/host/wrangler.jsonc' }, miniflare: { bindings: { ...timing } } })

const normal = workers({})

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
      { plugins: [normal], resolve: targetOf('workers'), test: { name: 'unit', include: ['test/**/*.test.ts'], exclude: ['test/net/**'], setupFiles: ['test/setup.ts', 'test/trace-setup.ts'] } },
      {
        plugins: [normal],
        resolve: targetOf('workers'),
        test: { name: 'e2e', include: ['e2e/**/*.test.ts'], exclude: ['e2e/timing/**', 'e2e/net/**'], setupFiles: ['test/setup.ts', 'test/trace-setup.ts'] },
      },
      {
        plugins: [workers({ WATCH_MS: '400', GC_INTERVAL_MS: '2000' })],
        resolve: targetOf('workers'),
        test: { name: 'e2e-timing', include: ['e2e/timing/**/*.test.ts'], setupFiles: ['test/setup.ts', 'test/trace-setup.ts'] },
      },
      net('unit-net', ['test/api.test.ts', 'test/net/**/*.test.ts']),
      net('e2e-net', ['e2e/**/*.test.ts'], ['e2e/timing/**', 'e2e/workers/**']),
      // Only with `bun run sim`, which takes minutes and prints numbers rather than checking.
      ...(process.env.BORROW_SIM ? [net('sim', ['sim/**/*.sim.ts'])] : []),
    ],
  },
})
