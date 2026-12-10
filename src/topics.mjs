import { getMarkedPeerId } from '@mtcute/node'
import { identifier, parseChatId, telegramFailure } from './messages.mjs'

const fail = code => ({ ok: false, code })

function topicFailure(error) {
  if (['CHANNEL_FORUM_MISSING', 'TOPIC_ID_INVALID'].includes(error?.text)) return fail('topic_unavailable')
  if (error?.text === 'TOPIC_DELETED') return fail('topic_deleted')
  const result = telegramFailure(error, 'topic_unavailable')
  return result.code === 'message_unavailable' ? fail('topic_unavailable') : result
}

function emojiId(value) {
  const id = value?.toString?.()
  return id && id !== '0' ? id : undefined
}

export function createTopicMethods(client) {
  async function resolve(chat) {
    const peer = await client.resolvePeer(chat)
    if (getMarkedPeerId(peer) !== chat) throw Object.assign(Error('Peer mismatch'), { text: 'PEER_ID_INVALID' })
    return peer
  }

  // mtcute's getForumTopicsById drops deleted topics, so read the raw answer.
  async function lookupTopic(chat, topicId) {
    const peer = await resolve(chat)
    const answer = await client.call({ _: 'messages.getForumTopicsByID', peer, topics: [topicId] })
    const topic = answer?.topics?.find(item => item?.id === topicId)
    if (topic?._ === 'forumTopicDeleted') return { state: 'deleted', peer }
    if (topic?._ === 'forumTopic' && typeof topic.title === 'string' && topic.title) return { state: 'live', raw: topic, peer }
  }

  function address(input) {
    const chat = parseChatId(input?.chatId)
    if (chat === undefined || !identifier(input.topicId)) return
    return chat
  }

  return {
    async getTopic(input) {
      const chat = address(input)
      if (chat === undefined) return fail('invalid_input')
      try {
        const found = await lookupTopic(chat, input.topicId)
        if (found?.state === 'deleted') return fail('topic_deleted')
        if (!found) return fail('topic_unavailable')
        const { raw } = found
        const icon = emojiId(raw.iconEmojiId)
        return {
          ok: true, chatId: input.chatId, topicId: input.topicId, title: raw.title, closed: raw.closed === true,
          ...(Number.isInteger(raw.iconColor) && { iconColor: raw.iconColor }), ...(icon && { iconEmojiId: icon })
        }
      } catch (error) {
        return topicFailure(error)
      }
    }
  }
}
