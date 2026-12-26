import { BackupError, backup } from './backup.ts'
import { ConfigError, dataDir, readConfig, tokensFile } from './config.ts'
import type { Log } from './registry.ts'
import { serve } from './server.ts'
import { DataDirInUse } from './sqlite.ts'
import { addToken, listTokens, revokeToken } from './tokens.ts'
import { TokensError } from '../core/http.ts'
import { resolve } from 'node:path'

import { CLIENT_USAGE, commands, type Io } from '../cli/commands.ts'
import { CliError } from '../cli/remote.ts'

const log: Log = (level, event, data = {}) => {
  const line = JSON.stringify({ at: Temporal.Now.instant().toString(), level, event, ...data })
  if (level === 'info') console.log(line)
  else console.error(line)
}

const USAGE = `usage:
${CLIENT_USAGE}

running a server:
  borrow serve                       start the server (configured by BORROW_* environment variables)
  borrow token add <role> <name>     add a token (role: agent | checker | admin) and print it once
  borrow token list                  show the name and role of every token
  borrow token revoke <name>         remove every token with that name
  borrow backup <directory>          copy every repository and its contents into a directory, while the server runs`

function clientIo(): Io {
  const interrupted = new Promise<void>((ok) => {
    const stop = () => {
      ok()
      // A command that is not waiting for the server just ends.
      setTimeout(() => process.exit(130), 3000).unref()
    }
    process.once('SIGINT', stop)
    process.once('SIGTERM', stop)
  })
  return {
    cwd: process.cwd(),
    env: process.env,
    out: (line) => console.log(line),
    err: (line) => console.error(line),
    async stdin() {
      const chunks: Buffer[] = []
      for await (const c of process.stdin) chunks.push(c as Buffer)
      return Buffer.concat(chunks).toString('utf8')
    },
    interrupted,
  }
}

async function main(args: string[]): Promise<number> {
  const env = process.env
  const [command, sub, ...rest] = args
  if (command === 'serve' && sub === undefined) {
    const running = await serve(readConfig(env), log)
    const stop = () => void running.stop().then(() => process.exit(0))
    process.on('SIGTERM', stop)
    process.on('SIGINT', stop)
    return -1
  }
  if (command === 'token' && sub === 'add' && rest.length === 2) {
    const file = tokensFile(env)
    console.log(await addToken(file, rest[0]!, rest[1]!))
    console.error(`added to ${file}; a running server picks it up within a second`)
    return 0
  }
  if (command === 'token' && sub === 'list' && rest.length === 0) {
    for (const c of await listTokens(tokensFile(env))) console.log(`${c.role}\t${c.name}`)
    return 0
  }
  if (command === 'token' && sub === 'revoke' && rest.length === 1) {
    const removed = await revokeToken(tokensFile(env), rest[0]!)
    if (removed === 0) {
      console.error(`no token named ${rest[0]}`)
      return 1
    }
    console.error(`revoked ${removed} token(s); a running server stops accepting them within a second`)
    return 0
  }
  if (command !== undefined && Object.hasOwn(commands, command)) return commands[command]!(clientIo(), args.slice(1))
  if (command === 'backup' && sub !== undefined && rest.length === 0) {
    const r = await backup(dataDir(env), resolve(sub))
    console.error(`backed up ${r.repositories} repositories and ${r.objects} objects (${r.copied} new) into ${resolve(sub)}`)
    return 0
  }
  console.error(USAGE)
  return 2
}

main(process.argv.slice(2)).then(
  (code) => {
    if (code >= 0) process.exit(code)
  },
  (e) => {
    if (e instanceof CliError) {
      console.error(`borrow: ${e.message}`)
      process.exit(e.code)
    }
    if (e instanceof ConfigError || e instanceof TokensError || e instanceof DataDirInUse || e instanceof BackupError) {
      log('error', 'cannot-start', { error: e.message })
      process.exit(1)
    }
    log('error', 'crashed', { error: String(e?.stack ?? e) })
    process.exit(1)
  },
)
