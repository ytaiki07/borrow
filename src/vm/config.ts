import { join, resolve } from 'node:path'

import { readSettings, SettingsError, type Settings } from '../core/settings.ts'

export interface Config {
  host: string
  port: number
  data: string
  tokens: { inline: string } | { file: string }
  tls: { cert: string; key: string } | null
  maxObjectBytes: number
  settings: Settings
}

export class ConfigError extends Error {}

type Env = Record<string, string | undefined>

function integer(env: Env, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name]
  if (raw === undefined || raw === '') return fallback
  const n = /^\d+$/.test(raw) ? Number(raw) : NaN
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new ConfigError(`${name} must be a whole number from ${min} to ${max}, not ${JSON.stringify(raw)}`)
  return n
}

export function dataDir(env: Env): string {
  return resolve(env.BORROW_DATA || './data')
}

export function tokensFile(env: Env): string {
  return resolve(env.BORROW_TOKENS_FILE || join(dataDir(env), 'tokens.json'))
}

export function readConfig(env: Env): Config {
  const cert = env.BORROW_TLS_CERT || ''
  const key = env.BORROW_TLS_KEY || ''
  if (Boolean(cert) !== Boolean(key)) throw new ConfigError('BORROW_TLS_CERT and BORROW_TLS_KEY must be given together')
  if (env.BORROW_TOKENS && env.BORROW_TOKENS_FILE) throw new ConfigError('give BORROW_TOKENS or BORROW_TOKENS_FILE, not both')
  let settings: Settings
  try {
    settings = readSettings((name) => env[`BORROW_${name}`], 'BORROW_')
  } catch (e) {
    if (e instanceof SettingsError) throw new ConfigError(e.message)
    throw e
  }
  return {
    host: env.BORROW_HOST || '127.0.0.1',
    port: integer(env, 'BORROW_PORT', 8787, 0, 65535),
    data: dataDir(env),
    tokens: env.BORROW_TOKENS ? { inline: env.BORROW_TOKENS } : { file: tokensFile(env) },
    tls: cert ? { cert: resolve(cert), key: resolve(key) } : null,
    maxObjectBytes: integer(env, 'BORROW_MAX_OBJECT_BYTES', 100 * 1024 * 1024, 1, 2 ** 31 - 1),
    settings,
  }
}
