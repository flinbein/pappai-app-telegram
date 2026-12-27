import { createHash } from 'node:crypto'
import { networkMiddlewares } from '@mtcute/core'
import { MemoryStorage, NodePlatform, TcpTransport, TelegramClient } from '@mtcute/node'
import { createMessageMethods, formatText, inlineButtons, telegramFailure } from './messages.mjs'
import { createMediaMethods, describeAttachments } from './media-download.mjs'
import { createMediaSendMethods } from './media-send.mjs'
import { createPlaceMethods } from './places.mjs'
import { createChatMethods } from './chats.mjs'
import { createTopicMethods } from './topics.mjs'
import { createInviteMethods } from './invites.mjs'
import { createTransferMethods } from './transfer.mjs'
import { createPinMethods } from './pins.mjs'
import { createReactionMethods } from './reactions.mjs'
import { createMembershipHandler } from './bot-membership.mjs'
import { createJoinRequestMethods } from './join-requests.mjs'
import { createPollAddressStore, createPollMethods } from './polls.mjs'
import { startRecoveringUpdates } from './update-recovery.mjs'

class QuietPlatform extends NodePlatform {
  getDefaultLogLevel() { return 0 }
}

const boundTemporaryKeys = new WeakMap()

function uploadWithTemporaryKey(context, next) {
  const { request, params } = context
  if (params?.kind === 'upload' &&
      (request._ === 'upload.saveFilePart' || request._ === 'upload.saveBigFilePart')) {
    // The upload pool can try a permanent key. Keep uploads on the PFS main connection.
    return next({ ...context, params: { ...params, kind: 'main' } })
  }
  return next(context)
}

export function createTelegramClient({ apiId, apiHash = '', usePfs, disableUpdates = true, catchUp = false }) {
  const storage = new MemoryStorage()
  const transport = new TcpTransport()
  const temporary = Promise.withResolvers()
  if (usePfs) {
    const setTemporaryKey = storage.authKeys.setTemp.bind(storage.authKeys)
    storage.authKeys.setTemp = (dc, index, key, expires) => {
      const result = setTemporaryKey(dc, index, key, expires)
      if (key) temporary.resolve()
      return result
    }
    // Refuse to send a frame encrypted with any permanent key, even if the SDK falls back.
    const permanentIds = new Set()
    const setPermanentKey = storage.authKeys.set.bind(storage.authKeys)
    storage.authKeys.set = (dc, key) => {
      if (key) permanentIds.add(createHash('sha1').update(key).digest().subarray(12).toString('hex'))
      return setPermanentKey(dc, key)
    }
    const makeCodec = transport.packetCodec.bind(transport)
    transport.packetCodec = dc => {
      const codec = makeCodec(dc)
      const encode = codec.encode.bind(codec)
      codec.encode = (frame, output) => {
        if (permanentIds.has(Buffer.from(frame.subarray(0, 8)).toString('hex'))) {
          throw new Error('Rejected MTProto frame encrypted with a permanent key')
        }
        return encode(frame, output)
      }
      return codec
    }
  }
  const client = new TelegramClient({
    apiId, apiHash, disableUpdates,
    ...(catchUp && { updates: { catchUp }, storageOptions: { peers: { updatesWriteInterval: 0 } } }),
    network: {
      usePfs,
      ...(usePfs && { middlewares: [...networkMiddlewares.basic(), uploadWithTemporaryKey] })
    },
    storage, transport,
    platform: new QuietPlatform()
  })
  boundTemporaryKeys.set(client, temporary.promise)
  return client
}

export async function connectBot(packet, { onUpdate, publishMessage = () => {}, publish = () => {}, receiveUpdates = true,
  updateDirectory, pollAddresses } = {}) {
  const recover = receiveUpdates && Boolean(updateDirectory)
  const client = createTelegramClient({ apiId: packet.apiId, usePfs: true, disableUpdates: !receiveUpdates, catchUp: recover })
  // The process checks authorization explicitly and keeps SDK diagnostics out of its output.
  client.onError.add(() => {})
  if (onUpdate && !recover) client.onUpdate.add(onUpdate)
  const verify = async () => {
    const [user] = await client.call({ _: 'users.getUsers', id: [{ _: 'inputUserSelf' }] },
      { abortSignal: AbortSignal.timeout(15_000) })
    if (user?._ !== 'user') throw new Error('Telegram did not confirm the bot identity')
    await client._client.storage.self.storeFrom(user)
    return { id: user.id, isBot: user.bot === true, username: user.username }
  }
  try {
    await client.importSession(packet.session)
    // An imported permanent key can let mtcute queue a frame before its temporary key is bound.
    const signal = AbortSignal.timeout(15_000)
    await new Promise((resolve, reject) => {
      const abort = () => reject(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
      const connected = Promise.all([client.connect(), boundTemporaryKeys.get(client)])
      connected.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
    })
    const bot = await verify()
    const messages = createMessageMethods(client, publishMessage, {
      botId: String(bot.id), emit: publish, describeAttachments
    })
    const pins = createPinMethods(client, { ...messages, emit: publish })
    const reactions = createReactionMethods(client, { resolveMessage: messages.resolveMessage, emit: publish })
    const addresses = pollAddresses ?? await createPollAddressStore(updateDirectory, packet.botId)
    const polls = createPollMethods(client, { ...messages, addresses, emit: publish, publish: publishMessage })
    const membership = createMembershipHandler(String(bot.id), publish, id => client.storage.peers.getCompleteById(id))
    const joinRequests = createJoinRequestMethods(client, publish)
    const topics = createTopicMethods(client, { botId: String(bot.id), emit: publish })
    const handleUpdate = update => {
      if (update.name === 'chat_member') return membership(update.data)
      if (update.name === 'bot_chat_join_request') return joinRequests.handleUpdate(update.data)
      if (update.name === 'new_message' && !update.data?.isScheduled) {
        return Promise.all([topics.handleMessage(update.data), messages.handleUpdate(update)])
      }
      return messages.handleUpdate(update)
    }
    const rawUpdateHandlers = new Map([
      ['updatePinnedMessages', pins.handleUpdate],
      ['updatePinnedChannelMessages', pins.handleUpdate],
      ['updateBotMessageReaction', reactions.handleUpdate],
      ['updateBotMessageReactions', reactions.handleUpdate],
      ['updateMessagePoll', polls.handleUpdate]
    ])
    if (!recover) {
      client.onUpdate.add(update => { void handleUpdate(update).catch(() => {}) })
      client.onRawUpdate.add(({ update }) => {
        const handle = rawUpdateHandlers.get(update._)
        if (handle) void handle(update).catch(() => {})
      })
    }
    const ready = Promise.withResolvers()
    let updateFailed = false
    let settleUpdates
    const outgoing = createMediaSendMethods(client, {
      ...messages, formatText, formatButtons: inlineButtons, telegramFailure, publish: publishMessage
    })
    return {
      bot,
      messages: {
        ...messages, ...outgoing, ...createPlaceMethods(client, { ...messages, formatButtons: inlineButtons, telegramFailure }),
        ...createChatMethods(client), ...topics, ...createInviteMethods(client), ...createTransferMethods(client, messages),
        pin: pins.pin, unpin: pins.unpin, unpinAll: pins.unpinAll, setReaction: reactions.setReaction,
        sendPoll: polls.sendPoll, closePoll: polls.closePoll,
        answerJoinRequest: joinRequests.answerJoinRequest,
        media: createMediaMethods(client, messages.find)
      },
      verify,
      async activate() {
        if (!recover) return client.startUpdatesLoop()
        settleUpdates = await startRecoveringUpdates(client, {
          directory: updateDirectory, botId: packet.botId,
          async handleUpdate(update) {
            await ready.promise
            if (client._client.destroyed) return
            await onUpdate?.(update)
            await handleUpdate(update)
          },
          rawUpdateTypes: rawUpdateHandlers,
          async handleRawUpdate(update) {
            await ready.promise
            if (!client._client.destroyed) await rawUpdateHandlers.get(update._)(update)
          },
          onFailure: () => { updateFailed = true }
        })
      },
      releaseUpdates: ready.resolve,
      get updateFailed() { return updateFailed },
      async close() {
        const closed = client.destroy()
        ready.resolve()
        await Promise.all([closed, settleUpdates?.()])
      }
    }
  } catch (error) {
    await client.destroy()
    throw error
  }
}
