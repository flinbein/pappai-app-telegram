import { identifier, parseChatId, telegramFailure } from './messages.mjs'

const fail = code => ({ ok: false, code })

export function createChatMethods(client) {
  async function findTopic(chat, topicId) {
    const [topic] = await client.getForumTopicsById(chat, topicId)
    return topic?.id === topicId ? topic : undefined
  }

  function topicFailure(error) {
    if (['CHANNEL_FORUM_MISSING', 'TOPIC_ID_INVALID'].includes(error?.text)) return fail('topic_unavailable')
    const result = telegramFailure(error, 'topic_unavailable')
    return result.code === 'message_unavailable' ? fail('topic_unavailable') : result
  }

  return {
    async getChat(address) {
      const chat = parseChatId(address?.chatId)
      if (chat === undefined) return fail('invalid_input')
      try {
        const peer = await client.getPeer(chat)
        const title = peer?.displayName
        if (peer?.id !== chat || typeof title !== 'string' || !title) return fail('peer_unavailable')
        return { ok: true, chatId: address.chatId, title }
      } catch (error) {
        return telegramFailure(error, 'peer_unavailable')
      }
    },
    async getTopic(address) {
      const chat = parseChatId(address?.chatId)
      if (chat === undefined || !identifier(address.topicId)) return fail('invalid_input')
      try {
        const topic = await findTopic(chat, address.topicId)
        if (typeof topic?.title !== 'string' || !topic.title) return fail('topic_unavailable')
        return { ok: true, chatId: address.chatId, topicId: address.topicId, title: topic.title }
      } catch (error) {
        return topicFailure(error)
      }
    },
    async setChatAction(address) {
      const chat = parseChatId(address?.chatId)
      if (chat === undefined || !['typing', 'cancel'].includes(address.action) ||
          (address.topicId !== undefined && !identifier(address.topicId))) return fail('invalid_input')
      const { topicId, action } = address
      if (topicId !== undefined) {
        try {
          if (!await findTopic(chat, topicId)) return fail('topic_unavailable')
        } catch (error) {
          return topicFailure(error)
        }
      }
      try {
        if (topicId === undefined) await client.sendTyping(chat, action)
        else await client.sendTyping(chat, action, { threadId: topicId })
        return { ok: true }
      } catch (error) {
        return telegramFailure(error, 'outcome_unknown')
      }
    }
  }
}
