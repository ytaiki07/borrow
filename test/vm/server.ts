import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

export const TOKENS = JSON.stringify({
  admin: { role: 'admin', name: 'admin' },
  a1: { role: 'agent', name: 'agent-1' },
  a2: { role: 'agent', name: 'agent-2' },
  ci: { role: 'checker', name: 'ci' },
})

const MAIN = resolve(import.meta.dirname, '../../src/vm/main.ts')

export interface Exit {
  code: number | null
  output: string
}

export function run(args: string[], env: Record<string, string>): Promise<Exit> {
  return new Promise((ok) => {
    const child = spawn('bun', [MAIN, ...args], { env: { PATH: process.env.PATH!, HOME: process.env.HOME!, ...env } })
    let output = ''
    child.stdout.on('data', (d) => (output += d))
    child.stderr.on('data', (d) => (output += d))
    child.on('exit', (code) => ok({ code, output }))
  })
}

// Runs bun itself (not the borrow entry point) with the given arguments, in a directory of choice.
export function bun(args: string[], opts: { env?: Record<string, string>; cwd?: string; stdin?: string } = {}): Promise<Exit> {
  return new Promise((ok) => {
    const child = spawn('bun', args, { cwd: opts.cwd, env: { PATH: process.env.PATH!, HOME: process.env.HOME!, ...opts.env } })
    let output = ''
    child.stdout.on('data', (d) => (output += d))
    child.stderr.on('data', (d) => (output += d))
    child.on('exit', (code) => ok({ code, output }))
    // A command that exits before reading its input would otherwise fail the write.
    child.stdin.on('error', () => {})
    child.stdin.end(opts.stdin ?? '')
  })
}

// Runs a borrow client command (clone, push, ...) in a working directory. BORROW_CLI names
// another client to run instead, such as the Blood build (blood/cli).
export function cli(cwd: string, args: string[], env: Record<string, string> = {}, stdin?: string): Promise<Exit> {
  const other = process.env.BORROW_CLI
  if (other) return exec(other, args, { cwd, env, stdin })
  return bun([MAIN, ...args], { cwd, env, stdin })
}

export function exec(file: string, args: string[], opts: { env?: Record<string, string>; cwd?: string; stdin?: string } = {}): Promise<Exit> {
  return new Promise((ok) => {
    const child = spawn(file, args, { cwd: opts.cwd, env: { PATH: process.env.PATH!, HOME: process.env.HOME!, ...opts.env } })
    let output = ''
    child.stdout.on('data', (d) => (output += d))
    child.stderr.on('data', (d) => (output += d))
    child.on('exit', (code) => ok({ code, output }))
    // A command that exits before reading its input would otherwise fail the write.
    child.stdin.on('error', () => {})
    child.stdin.end(opts.stdin ?? '')
  })
}

export async function tempDir(): Promise<{ path: string; remove(): Promise<void> }> {
  const path = await mkdtemp(join(tmpdir(), 'borrow-vm-'))
  return { path, remove: () => rm(path, { recursive: true, force: true }) }
}

export interface Server {
  url: string
  data: string
  output(): string
  stop(signal?: NodeJS.Signals): Promise<Exit>
}

export function start(data: string, env: Record<string, string> = {}): Promise<Server> {
  const child = spawn('bun', [MAIN, 'serve'], {
    env: { PATH: process.env.PATH!, HOME: process.env.HOME!, BORROW_DATA: data, BORROW_PORT: '0', BORROW_TOKENS: TOKENS, ...env },
  })
  let output = ''
  const exited = new Promise<Exit>((ok) => child.on('exit', (code) => ok({ code, output })))
  return new Promise((ok, ng) => {
    const onData = (d: Buffer) => {
      output += d
      for (const line of output.split('\n')) {
        if (!line.includes('"listening"')) continue
        const { url } = JSON.parse(line) as { url: string }
        ok({
          url,
          data,
          output: () => output,
          stop: (signal = 'SIGTERM') => {
            child.kill(signal)
            return exited
          },
        })
      }
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', (d) => (output += d))
    void exited.then((e) => ng(new Error(`the server exited before listening (${e.code}):\n${e.output}`)))
  })
}
