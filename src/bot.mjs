import { mkdir } from 'node:fs/promises'
import { botStreamSocket } from './bot-streams.mjs'
import { withProcessRpc } from './process-rpc.mjs'
import { createSessionStore } from './bootstrap.mjs'
import { createBotConnection } from './bot-session.mjs'
import { requestSession, runBotProcess } from './pappai.mjs'
import { connectBot } from './telegram.mjs'
import { createMessagePublisher } from './messages.mjs'

const authorizerId = process.env.TELEGRAM_AUTHORIZER_APP_ID
const token = process.env.TELEGRAM_BOT_TOKEN
const privateDirectory = '/tmp/pappai-telegram'

try {
  await mkdir(privateDirectory, { recursive: true, mode: 0o700 })
  await withProcessRpc(rpc => runBotProcess({
    ...rpc,
    streamSocket: botStreamSocket,
    createConnection(onStatus, publish) {
      const publishMessage = createMessagePublisher(publish)
      return createBotConnection({
        store: createSessionStore(privateDirectory),
        requestSession: () => requestSession({ authorizerId, token }),
        connect: packet => connectBot(packet, { publishMessage, publish, updateDirectory: privateDirectory }),
        onStatus
      })
    }
  }))
} catch {
  process.stderr.write('Telegram bot process stopped with an error.\n')
  process.exitCode = 1
}

// Stop promptly after closing the client, even if SDK timers are still registered.
await new Promise(resolve => process.stdout.write('', resolve))
await new Promise(resolve => process.stderr.write('', resolve))
process.exit(process.exitCode ?? 0)
