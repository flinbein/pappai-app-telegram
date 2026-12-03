import { mkdirSync } from 'node:fs'
import { openHistoryStore, parseRetentionDays } from './store-db.mjs'
import { runStoreProcess } from './store-process.mjs'

const directory = '/tmp/pappai-telegram-store'
let store
try {
  const retentionDays = parseRetentionDays(process.env.TELEGRAM_STORE_RETENTION_DAYS)
  process.umask(0o077)
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  store = openHistoryStore(directory + '/history.sqlite', { retentionDays })
  await runStoreProcess({ store, input: process.stdin, output: process.stdout })
} catch {
  process.stderr.write('Telegram history storage stopped. Check its retention option and private database.\n')
  process.exitCode = 1
} finally {
  store?.close()
}
