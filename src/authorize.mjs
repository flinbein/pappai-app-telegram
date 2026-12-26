import { authorizationTimeoutMs, issueSession, readBounded, tokenLimit } from './bootstrap.mjs'
import { createTelegramClient } from './telegram.mjs'

const deadline = setTimeout(() => {
  process.stderr.write('Telegram authorization timed out.\n')
  process.exit(1)
}, authorizationTimeoutMs)

try {
  const token = (await readBounded(process.stdin, tokenLimit)).toString('utf8')
  const session = await issueSession({
    token, apiId: process.env.TELEGRAM_API_ID, apiHash: process.env.TELEGRAM_API_HASH,
    caller: process.env.TELEGRAM_CALLER
  }, createTelegramClient)
  await new Promise(resolve => process.stdout.write(JSON.stringify(session) + '\n', resolve))
} catch {
  await new Promise(resolve => process.stderr.write('Telegram authorization failed.\n', resolve))
  process.exitCode = 1
} finally {
  clearTimeout(deadline)
}

// The SDK can leave timer handles after closing. The pipe result is already flushed.
process.exit(process.exitCode ?? 0)
