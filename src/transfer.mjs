import { Message, PeersIndex } from '@mtcute/node'
import { identifier, parseChatId, peerId, telegramFailure } from './messages.mjs'

const fail = code => ({ ok: false, code })
const copyMedia = new Set(['messageMediaEmpty', 'messageMediaWebPage', 'messageMediaPhoto', 'messageMediaDocument'])
const ordinaryPeers = new Set(['user', 'chat', 'channel'])
const newMessageUpdates = new Set(['updateNewMessage', 'updateNewChannelMessage'])
const hasOnlyKeys = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).every(key => keys.includes(key))
const isAddress = address => parseChatId(address?.chatId) !== undefined &&
  (address.topicId === undefined || identifier(address.topicId))

function validInput(data) {
  if (!hasOnlyKeys(data, ['source', 'destination', 'idempotencyKey', 'retryOfCallId'])) return false
  const { source, destination } = data
  return hasOnlyKeys(source, ['chatId', 'topicId', 'messageIds']) && isAddress(source) &&
    hasOnlyKeys(destination, ['chatId', 'topicId']) && isAddress(destination) &&
    Array.isArray(source.messageIds) && source.messageIds.length >= 1 && source.messageIds.length <= 100 &&
    [...source.messageIds].every(identifier) && new Set(source.messageIds).size === source.messageIds.length
}

function failure(error, fallback) {
  const reason = error?.text ?? ''
  if (reason === 'CHAT_FORWARDS_RESTRICTED') return fail('protected_content')
  if (['CHANNEL_FORUM_MISSING', 'TOPIC_ID_INVALID', 'TOPIC_DELETED', 'TOPIC_CLOSED'].includes(reason)) {
    return fail('topic_unavailable')
  }
  if (reason === 'CHAT_ID_INVALID') return fail('peer_unavailable')
  if (/^(?:CHAT_SEND_[A-Z_]+_FORBIDDEN|CHAT_GUEST_SEND_FORBIDDEN|CHAT_RESTRICTED)$/.test(reason)) {
    return fail('telegram_forbidden')
  }
  return telegramFailure(error, fallback)
}

export function createTransferMethods(client, { find, findMany, completeSend, randomId }) {
  async function checkPeer(address) {
    const chat = Number(address.chatId)
    let peer
    try {
      peer = await client.getPeer(chat)
      if (peer?.id !== chat || !ordinaryPeers.has(peer.raw._) || peer.raw.monoforum) return fail('peer_unavailable')
    } catch (error) {
      return failure(error, 'peer_unavailable')
    }
    if (address.topicId !== undefined) {
      try {
        const [topic] = await client.getForumTopicsById(chat, address.topicId)
        if (topic?.id !== address.topicId || peerId(topic.raw.peer) !== address.chatId) return fail('topic_unavailable')
      } catch (error) {
        return failure(error, 'topic_unavailable')
      }
    }
    return { ok: true, peer }
  }

  async function confirmedMessages(response, randomIds, destination) {
    client.handleClientUpdate(response, true)
    if (!Array.isArray(response.updates)) return []
    const mappings = new Map()
    const sent = new Map()
    for (const update of response.updates) {
      if (update._ === 'updateMessageID') mappings.set(update.randomId.toString(), update.id)
      if (newMessageUpdates.has(update._) && update.message._ === 'message') sent.set(update.message.id, update.message)
    }
    const peers = PeersIndex.from(response)
    const messageIds = new Set(randomIds.map(random => mappings.get(random.toString())).filter(identifier))
    const confirmed = []
    for (const id of messageIds) {
      try {
        const raw = sent.get(id)
        const message = raw ? new Message(raw, peers) : await find(destination, id)
        if (!message) continue
        const result = await completeSend(destination, message, destination.topicId)
        if (result.ok) {
          const { chatId, topicId, messageId } = result.message
          confirmed.push({ chatId, ...(topicId !== undefined && { topicId }), messageId })
        }
      } catch {
        // A missing confirmation does not invalidate other mapped messages.
      }
    }
    return confirmed
  }

  async function transfer(operation, data, context) {
    if (!validInput(data)) return fail('invalid_input')
    const { source, destination, idempotencyKey, retryOfCallId } = data
    const { messageIds, ...sourceAddress } = source
    const copy = operation === 'copy'
    let randomIds
    try {
      randomIds = messageIds.map(messageId => randomId(operation,
        { ...destination, idempotencyKey, retryOfCallId }, context, { source: sourceAddress, messageId }))
    } catch {
      return fail('invalid_input')
    }
    const from = await checkPeer(source)
    if (!from.ok) return from
    if (from.peer.raw.noforwards) return fail('protected_content')
    const to = await checkPeer(destination)
    if (!to.ok) return to
    let messages
    try {
      messages = await findMany(source, messageIds)
    } catch (error) {
      return failure(error, 'message_unavailable')
    }
    if (messages.some(message => !message)) return fail('message_unavailable')
    for (const { raw } of messages) {
      if (raw.noforwards || raw.media?.ttlSeconds !== undefined) return fail('protected_content')
      if (raw._ !== 'message' || (copy && (raw.richMessage || (raw.media && !copyMedia.has(raw.media._))))) {
        return fail('unsupported_message')
      }
    }
    try {
      const timeout = AbortSignal.timeout(20_000)
      const abortSignal = context?.signal ? AbortSignal.any([timeout, context.signal]) : timeout
      abortSignal.throwIfAborted()
      // The forward RPC enforces Telegram's current source protection even when copying.
      const response = await client.call({
        _: 'messages.forwardMessages', fromPeer: from.peer.inputPeer, toPeer: to.peer.inputPeer,
        id: messageIds, randomId: randomIds,
        ...(copy && { dropAuthor: true }),
        ...(destination.topicId > 1 && { topMsgId: destination.topicId })
      }, { abortSignal })
      const confirmed = await confirmedMessages(response, randomIds, destination)
      if (confirmed.length === messageIds.length) return { ok: true, messages: confirmed }
      if (confirmed.length) return { ...fail('partial_transfer'), messages: confirmed }
      return fail('outcome_unknown')
    } catch (error) {
      return failure(error, 'outcome_unknown')
    }
  }

  return {
    copy: (data, context) => transfer('copy', data, context),
    forward: (data, context) => transfer('forward', data, context)
  }
}
