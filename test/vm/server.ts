import { spawn } from 'node:child_process'
import { createWriteStream } from 'node:fs'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

export const TOKENS = JSON.stringify({
  admin: { role: 'admin', name: 'admin' },
  a1: { role: 'agent', name: 'agent-1' },
  a2: { role: 'agent', name: 'agent-2' },
  ci: { role: 'checker', name: 'ci' },
})

const ROOT = resolve(import.meta.dirname, '../..')
const WORKERD = join(ROOT, 'node_modules/.bin/workerd')
// The server as it runs on a VM: the binary `bun run build:server` makes from wrangler.jsonc
// (workerd with the same code inside). BORROW_SERVER names another build of it.
const SERVER = process.env.BORROW_SERVER || join(ROOT, 'dist/borrow-server')
// How a VM starts it (deploy/borrow.service and the Dockerfile run the same script).
export const SERVE = join(ROOT, 'deploy/borrow-serve')
// The Blood build of the borrow command (`bun run build:cli`). BORROW_CLI names another.
const CLI = process.env.BORROW_CLI || join(ROOT, 'dist/client/borrow')

export interface Exit {
  code: number | null
  signal?: NodeJS.Signals | null
  output: string
}

export function exec(file: string, args: string[], opts: { env?: Record<string, string>; cwd?: string; stdin?: string } = {}): Promise<Exit> {
  return new Promise((ok) => {
    const child = spawn(file, args, { cwd: opts.cwd, env: { PATH: process.env.PATH!, HOME: process.env.HOME!, ...opts.env } })
    let output = ''
    child.stdout.on('data', (d) => (output += d))
    child.stderr.on('data', (d) => (output += d))
    child.on('exit', (code, signal) => ok({ code, signal, output }))
    // A command that exits before reading its input would otherwise fail the write.
    child.stdin.on('error', () => {})
    child.stdin.end(opts.stdin ?? '')
  })
}

// Runs bun itself with the given arguments, in a directory of choice.
export const bun = (args: string[], opts: { env?: Record<string, string>; cwd?: string; stdin?: string } = {}) => exec('bun', args, opts)

// Runs a borrow command (clone, push, ...) in a working directory.
export const cli = (cwd: string, args: string[], env: Record<string, string> = {}, stdin?: string) => exec(CLI, args, { cwd, env, stdin })

export const cliPath = () => CLI

export async function tempDir(): Promise<{ path: string; remove(): Promise<void> }> {
  const path = await mkdtemp(join(tmpdir(), 'borrow-vm-'))
  return { path, remove: () => rm(path, { recursive: true, force: true }) }
}

// Builds the server with other vars in wrangler.jsonc, as an operator does to change a setting:
// vars are fixed when the binary is built, as they are when a Worker is deployed.
export async function buildServer(vars: Record<string, string>): Promise<{ path: string; remove(): Promise<void> }> {
  const config = JSON.parse((await readFile(join(ROOT, 'wrangler.jsonc'), 'utf8')).replace(/^\s*\/\/.*$/gm, ''))
  const dir = await tempDir()
  // The config stays next to the code it names, in dist/ (which git ignores).
  const file = join(ROOT, `dist/test-wrangler-${process.pid}-${Math.random().toString(36).slice(2)}.json`)
  await writeFile(file, JSON.stringify({ ...config, $schema: undefined, main: '../src/core/main.ts', vars: { ...config.vars, ...vars } }))
  const path = join(dir.path, 'borrow-server')
  try {
    const child = spawn(WORKERD, ['compile', file], { stdio: ['ignore', 'pipe', 'pipe'] })
    const out = createWriteStream(path)
    child.stdout.pipe(out)
    let err = ''
    child.stderr.on('data', (d) => (err += d))
    const written = new Promise<void>((ok, ng) => (out.on('close', ok), out.on('error', ng)))
    const code = await new Promise<number | null>((ok) => child.on('exit', ok))
    if (code !== 0) throw new Error(`workerd compile failed (${code}): ${err}`)
    await written
  } finally {
    await rm(file, { force: true })
  }
  await chmod(path, 0o755)
  return { path, remove: dir.remove }
}

export interface Server {
  url: string
  data: string
  output(): string
  stop(signal?: NodeJS.Signals, killAfterMs?: number): Promise<Exit>
}

export interface StartOptions {
  // Environment variables; TOKENS is set to the test tokens unless this sets it to null.
  env?: Record<string, string | null>
  // Another build of the server (see buildServer).
  server?: string
}

// Starts the server on a data directory the way a VM does, on a free port.
export function start(data: string, opts: StartOptions = {}): Promise<Server> {
  const vars = Object.fromEntries(Object.entries({ TOKENS, ...opts.env }).filter((e): e is [string, string] => e[1] !== null))
  const child = spawn(SERVE, [], {
    env: { PATH: process.env.PATH!, HOME: process.env.HOME!, BORROW_DATA: data, BORROW_LISTEN: '127.0.0.1:0', BORROW_SERVER: opts.server ?? SERVER, ...vars },
  })
  let output = ''
  const exited = new Promise<Exit>((ok) => child.on('exit', (code, signal) => ok({ code, signal, output })))
  let stopping: Promise<Exit> | undefined
  return new Promise((ok, ng) => {
    // workerd says where it listens on stderr.
    const onData = (d: Buffer) => {
      output += d
      const m = /Listening on (http:\/\/\S+)/.exec(output)
      if (m)
        ok({
          url: m[1]!,
          data,
          output: () => output,
          // SIGTERM ends the server once no connection is open; open WebSockets keep it waiting,
          // so after a while (3 seconds unless told) it is killed, as systemd does after
          // TimeoutStopSec.
          stop: (signal = 'SIGTERM', killAfterMs = 3000) =>
            (stopping ??= (async () => {
              child.kill(signal)
              const timer = setTimeout(() => child.kill('SIGKILL'), killAfterMs)
              try {
                return await exited
              } finally {
                clearTimeout(timer)
              }
            })()),
        })
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', onData)
    void exited.then((e) => ng(new Error(`the server exited before listening (${e.code}):\n${e.output}`)))
  })
}
