import { mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { createOwnerPublisher, openOwnerStore } from './owners.mjs'
import { botStreamSocket } from './bot-streams.mjs'
import { withProcessRpc } from './process-rpc.mjs'
import { createSessionStore } from './bootstrap.mjs'
import { createBotConnection } from './bot-session.mjs'
import { requestSession, runBotProcess } from './pappai.mjs'
import { connectBot } from './telegram.mjs'
import { createPollAddressStore } from './polls.mjs'
import { createMessagePublisher } from './messages.mjs'

const authorizerId = process.env.TELEGRAM_AUTHORIZER_APP_ID
const token = process.env.TELEGRAM_BOT_TOKEN
// /tmp of an APP survives its restarts but not a restart of the controller; a file key can hold the data instead.
const privateDirectory = process.env.TELEGRAM_DATA_DIRECTORY || '/tmp/pappai-telegram'

let owners
try {
  await mkdir(privateDirectory, { recursive: true, mode: 0o700 })
  await mkdir(dirname(botStreamSocket), { recursive: true, mode: 0o700 })
  owners = openOwnerStore(join(privateDirectory, 'owners.sqlite'))
  await withProcessRpc(rpc => runBotProcess({
    ...rpc,
    streamSocket: botStreamSocket,
    owners,
    createConnection(onStatus, rawPublish) {
      const publish = createOwnerPublisher(rawPublish, owners)
      const publishMessage = createMessagePublisher(publish)
      let pollState
      return createBotConnection({
        store: createSessionStore(privateDirectory),
        requestSession: () => requestSession({ authorizerId, token }),
        async connect(packet) {
          // Reauthorization briefly overlaps two clients. Both use the same address registry.
          if (pollState?.botId !== packet.botId) {
            pollState = { botId: packet.botId, addresses: await createPollAddressStore(privateDirectory, packet.botId) }
          }
          return connectBot(packet, { publishMessage, publish, updateDirectory: privateDirectory, pollAddresses: pollState.addresses })
        },
        onStatus
      })
    }
  }))
} catch {
  process.stderr.write('Telegram bot process stopped with an error.\n')
  process.exitCode = 1
} finally {
  owners?.close()
}

// Stop promptly after closing the client, even if SDK timers are still registered.
await new Promise(resolve => process.stdout.write('', resolve))
await new Promise(resolve => process.stderr.write('', resolve))
process.exit(process.exitCode ?? 0)
