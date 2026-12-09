import { getMarkedPeerId } from '@mtcute/node'
import { identifier, parseChatId, peerId, telegramFailure, topicId } from './messages.mjs'

const fail = code => ({ ok: false, code })
const pinChanged = 'telegram.message.pinChanged'
const ordinaryPeers = new Set(['user', 'chat', 'channel'])

function pinFailure(error, fallback) {
  if (error?.text === 'PIN_RESTRICTED') return fail('telegram_forbidden')
  if (error?.text === 'CHAT_INVALID') return fail('peer_unavailable')
  if (['CHANNEL_FORUM_MISSING', 'TOPIC_ID_INVALID', 'TOPIC_DELETED', 'TOPIC_CLOSED'].includes(error?.text)) {
    return fail('topic_unavailable')
  }
  return telegramFailure(error, fallback)
}

function deadline(context) {
  const timeout = AbortSignal.timeout(20_000)
  return context?.signal ? AbortSignal.any([timeout, context.signal]) : timeout
}

export function createPinMethods(client, { resolveMessage, findMany, emit }) {
  async function changePin(address, pinned, context) {
    if (pinned && address?.notify !== undefined && typeof address.notify !== 'boolean') return fail('invalid_input')
    const target = await resolveMessage(address)
    if (!target.ok) return target
    let peer
    try {
      peer = await client.resolvePeer(target.chat)
      if (getMarkedPeerId(peer) !== target.chat) return fail('peer_unavailable')
    } catch (error) {
      return pinFailure(error, 'peer_unavailable')
    }
    try {
      const abortSignal = deadline(context)
      abortSignal.throwIfAborted()
      const update = await client.call({
        _: 'messages.updatePinnedMessage', peer, id: address.messageId,
        ...(pinned ? { silent: address.notify !== true } : { unpin: true })
      }, { abortSignal })
      client.handleClientUpdate(update, false)
      return { ok: true }
    } catch (error) {
      if (error?.text === 'CHAT_NOT_MODIFIED') return { ok: true }
      return pinFailure(error, 'outcome_unknown')
    }
  }

  return {
    pin: (address, context) => changePin(address, true, context),
    unpin: (address, context) => changePin(address, false, context),
    async unpinAll(address, context) {
      const chat = parseChatId(address?.chatId)
      if (chat === undefined || (address.topicId !== undefined && !identifier(address.topicId))) return fail('invalid_input')
      const { topicId: topMsgId } = address
      let peer, target
      try {
        target = await client.getPeer(chat)
        if (target?.id !== chat || !ordinaryPeers.has(target.raw?._)) return fail('peer_unavailable')
        peer = await client.resolvePeer(chat)
        if (getMarkedPeerId(peer) !== chat) return fail('peer_unavailable')
      } catch (error) {
        return pinFailure(error, 'peer_unavailable')
      }
      if (topMsgId !== undefined) {
        if (target.raw.monoforum || (target.raw._ !== 'user' && target.isForum !== true)) return fail('unsupported_scope')
        try {
          const [topic] = await client.getForumTopicsById(peer, topMsgId)
          if (topic?.id !== topMsgId || peerId(topic.raw?.peer) !== address.chatId) return fail('topic_unavailable')
        } catch (error) {
          return pinFailure(error, 'topic_unavailable')
        }
      }

      const abortSignal = deadline(context)
      const request = { _: 'messages.unpinAllMessages', peer, ...(topMsgId !== undefined && { topMsgId }) }
      let partial = false
      try {
        while (true) {
          abortSignal.throwIfAborted()
          const result = await client.call(request, { abortSignal })
          if (result?._ !== 'messages.affectedHistory' || !Number.isInteger(result.offset) || result.offset < 0) {
            return fail('outcome_unknown')
          }
          if (result.offset === 0) return { ok: true }
          partial = true
        }
      } catch (error) {
        if (error?.text === 'CHAT_NOT_MODIFIED') return { ok: true }
        return partial ? fail('outcome_unknown') : pinFailure(error, 'outcome_unknown')
      }
    },
    async handleUpdate(update) {
      let peer
      if (update?._ === 'updatePinnedMessages') peer = update.peer
      else if (update?._ === 'updatePinnedChannelMessages') peer = { _: 'peerChannel', channelId: update.channelId }
      else return
      const chatId = peerId(peer)
      if (!chatId || typeof update.pinned !== 'boolean' || !Array.isArray(update.messages)) return
      const ids = [...new Set(update.messages.filter(identifier))]
      for (let start = 0; start < ids.length; start += 100) {
        const batch = ids.slice(start, start + 100)
        const found = peer._ === 'peerChat' ? [] : await findMany({ chatId }, batch).catch(() => [])
        for (const [index, messageId] of batch.entries()) {
          const message = found[index]
          const topic = message && topicId(message)
          await emit(pinChanged, { chatId, messageId, pinned: update.pinned,
            ...(identifier(topic) && { topicId: topic }) }, true)
        }
      }
    }
  }
}
