import { withProcessRpc } from './process-rpc.mjs'
import { mkdirSync } from 'node:fs'
import { dirname, isAbsolute } from 'node:path'
import { openHistoryStore, parseRetentionDays } from './store-db.mjs'
import { runStoreProcess } from './store-process.mjs'

let store
try {
  const retentionDays = parseRetentionDays(process.env.TELEGRAM_STORE_RETENTION_DAYS)
  const databasePath = process.env.TELEGRAM_STORE_DATABASE_PATH || '/tmp/pappai-telegram-store/history.sqlite'
  if (!isAbsolute(databasePath)) throw Error('Expected an absolute database path')
  process.umask(0o077)
  mkdirSync(dirname(databasePath), { recursive: true, mode: 0o700 })
  store = openHistoryStore(databasePath, { retentionDays })
  await withProcessRpc(rpc => runStoreProcess({ store, ...rpc }))
} catch {
  process.stderr.write('Telegram history storage stopped. Check retentionDays, databasePath and write access to the database directory.\n')
  process.exitCode = 1
} finally {
  store?.close()
}
