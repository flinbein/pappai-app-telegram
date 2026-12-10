import { getMarkedPeerId } from '@mtcute/node'
import Long from 'long'
import { identifier, parseChatId, peerId, telegramFailure } from './messages.mjs'
import { randomId } from './retry.mjs'

const fail = code => ({ ok: false, code })
const changed = 'telegram.topic.changed'
// Telegram accepts only these creation colors.
export const topicColors = [0x6FB9F0, 0xFFD67E, 0xCB86DB, 0x8EEE98, 0xFF93B2, 0xFB6F5F]
const forbidden = /^(?:CHAT_ADMIN_REQUIRED|RIGHT_FORBIDDEN|BOT_FORUM_\w+_FORBIDDEN)$/
const validTitle = title => typeof title === 'string' && title.trim().length > 0 && [...title].length <= 128
const validEmoji = id => typeof id === 'string' && /^[1-9][0-9]{0,19}$/.test(id) && BigInt(id) < 2n ** 63n

function changeFailure(error, fallback) {
  if (forbidden.test(error?.text ?? '')) return fail('telegram_forbidden')
  if (error?.text === 'CHANNEL_FORUM_MISSING') return fail('peer_unavailable')
  return telegramFailure(error, fallback)
}

// Topic IDs in private bot chats live in the user's message space and come only from the reply header.
function serviceTopic(raw) {
  const reply = raw.replyTo?._ === 'messageReplyHeader' ? raw.replyTo : undefined
  if (raw.peerId?._ === 'peerUser') return reply?.forumTopic === true ? reply.replyToTopId : undefined
  if (raw.action?._ === 'messageActionTopicCreate') return raw.id
  // Edits of General carry no reply header.
  return reply?.replyToTopId ?? reply?.replyToMsgId ?? 1
}

export function topicChange(raw) {
  if (raw?._ !== 'messageService' || !identifier(raw.id)) return
  const action = raw.action
  if (!['messageActionTopicCreate', 'messageActionTopicEdit'].includes(action?._)) return
  const chatId = peerId(raw.peerId)
  const topicId = serviceTopic(raw)
  const time = new Date(raw.date * 1000)
  if (!chatId || !identifier(topicId) || Number.isNaN(time.getTime())) return
  let kind
  if (action._ === 'messageActionTopicCreate') kind = 'created'
  else if (typeof action.closed === 'boolean') kind = action.closed ? 'closed' : 'reopened'
  else if (typeof action.title === 'string' || action.iconEmojiId !== undefined) kind = 'edited'
  else return
  // Incoming private messages omit fromId; their author is the chat peer.
  const author = raw.fromId ?? (raw.peerId?._ === 'peerUser' ? raw.peerId : undefined)
  const userId = author?._ === 'peerUser' && !raw.out ? String(author.userId) : undefined
  return {
    key: chatId + '/' + raw.id,
    data: {
      chatId, topicId, action: kind, ...(typeof action.title === 'string' && action.title && { title: action.title }),
      ...(typeof action.closed === 'boolean' && { closed: action.closed }), ...(userId && { userId }),
      occurredAt: time.toISOString()
    }
  }
}

function serviceMessages(updates) {
  return (updates?.updates ?? []).filter(update => ['updateNewMessage', 'updateNewChannelMessage'].includes(update?._))
    .map(update => update.message)
}

// The answer to deleteTopicHistory lists no message IDs, so ask mtcute to fetch the difference now
// instead of waiting for the next gap; mtcute itself uses updateChannelTooLong for this.
function requestDifference(client, peer, pts) {
  if (peer?._ === 'inputPeerChannel') {
    client.handleClientUpdate({ _: 'updates', updates: [{ _: 'updateChannelTooLong', channelId: peer.channelId, pts }],
      users: [], chats: [], date: 0, seq: 0 }, false)
  } else client.handleClientUpdate({ _: 'updatesTooLong' }, false)
}

function deadline(context) {
  const timeout = AbortSignal.timeout(20_000)
  return context?.signal ? AbortSignal.any([timeout, context.signal]) : timeout
}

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

export function createTopicMethods(client, { botId, emit = () => {} } = {}) {
  const published = new Set()
  // Method results swallow publication failures; updates rethrow them so recovery can replay the update.
  async function publish(change, strict = false) {
    if (change.key) {
      if (published.has(change.key)) return
      published.add(change.key)
      if (published.size > 4096) published.delete(published.values().next().value)
    }
    try {
      await emit(changed, change.data, true)
    } catch (error) {
      if (change.key) published.delete(change.key)
      if (strict) throw error
    }
  }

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

  // Verify the topic, apply one change and publish it from the reply or, when Telegram sends none, from the request.
  async function changeTopic(input, context, request, action) {
    const chat = address(input)
    if (chat === undefined) return fail('invalid_input')
    let found
    try {
      found = await lookupTopic(chat, input.topicId)
    } catch (error) {
      return topicFailure(error)
    }
    if (found?.state === 'deleted') return fail('topic_deleted')
    if (!found) return fail('topic_unavailable')
    let updates
    try {
      updates = await client.call({ _: 'messages.editForumTopic', peer: found.peer, topicId: input.topicId, ...request },
        { abortSignal: deadline(context) })
    } catch (error) {
      if (error?.text === 'TOPIC_NOT_MODIFIED') return { ok: true }
      if (error?.text === 'TOPIC_DELETED') return fail('topic_deleted')
      return changeFailure(error, 'outcome_unknown')
    }
    // Dispatch the answer so its service message reaches the shared handlers now, not via a later difference.
    client.handleClientUpdate(updates, false)
    const change = serviceMessages(updates).map(topicChange).find(item => item?.data.chatId === input.chatId)
    await publish(change ?? { data: {
      chatId: input.chatId, topicId: input.topicId, action,
      ...(request.title !== undefined && { title: request.title }),
      ...(request.closed !== undefined && { closed: request.closed }), occurredAt: new Date().toISOString()
    } })
    return { ok: true }
  }

  function setClosed(input, context, closed) {
    const chat = parseChatId(input?.chatId)
    // Telegram has no closed state for topics in private bot chats.
    if (chat !== undefined && chat > 0) return fail('telegram_forbidden')
    return changeTopic(input, context, { closed }, closed ? 'closed' : 'reopened')
  }

  return {
    async handleMessage(message) {
      const change = topicChange(message?.raw)
      if (change) await publish(change, true)
    },
    editTopic(input, context) {
      const { title, iconEmojiId } = input ?? {}
      if ((title === undefined && iconEmojiId === undefined) || input.topicId === 1 ||
          (title !== undefined && !validTitle(title)) ||
          (iconEmojiId !== undefined && iconEmojiId !== null && !validEmoji(iconEmojiId))) return fail('invalid_input')
      return changeTopic(input, context, {
        ...(title !== undefined && { title }),
        ...(iconEmojiId !== undefined && { iconEmojiId: iconEmojiId === null ? Long.ZERO : Long.fromString(iconEmojiId) })
      }, 'edited')
    },
    closeTopic: (input, context) => setClosed(input, context, true),
    reopenTopic: (input, context) => setClosed(input, context, false),
    async deleteTopic(input, context) {
      const chat = address(input)
      if (chat === undefined || input.topicId === 1) return fail('invalid_input')
      let found
      try {
        found = await lookupTopic(chat, input.topicId)
      } catch (error) {
        return topicFailure(error)
      }
      if (found?.state === 'deleted') return fail('topic_deleted')
      if (!found) return fail('topic_unavailable')
      let pts
      try {
        const abortSignal = deadline(context)
        for (;;) {
          const result = await client.call({ _: 'messages.deleteTopicHistory', peer: found.peer, topMsgId: input.topicId },
            { abortSignal })
          pts = result?.pts ?? pts ?? 0
          if (!(result?.offset > 0)) break
        }
      } catch (error) {
        if (pts === undefined) return changeFailure(error, 'outcome_unknown')
        requestDifference(client, found.peer, pts)
        return fail('outcome_unknown')
      }
      requestDifference(client, found.peer, pts)
      return { ok: true }
    },
    async createTopic(input, context) {
      const chat = parseChatId(input?.chatId)
      const { title, iconColor, iconEmojiId } = input ?? {}
      if (chat === undefined || !validTitle(title) || (iconColor !== undefined && !topicColors.includes(iconColor)) ||
          (iconEmojiId !== undefined && !validEmoji(iconEmojiId))) return fail('invalid_input')
      let id
      try {
        id = randomId(botId, 'topicCreate', { ...input, topicId: undefined }, context, { title, iconColor, iconEmojiId })
      } catch {
        return fail('invalid_input')
      }
      let peer
      try {
        peer = await resolve(chat)
      } catch (error) {
        return changeFailure(error, 'peer_unavailable')
      }
      let updates
      try {
        updates = await client.call({
          _: 'messages.createForumTopic', peer, title, randomId: id,
          ...(iconColor !== undefined && { iconColor }), ...(iconEmojiId !== undefined && { iconEmojiId: Long.fromString(iconEmojiId) })
        })
      } catch (error) {
        return changeFailure(error, 'outcome_unknown')
      }
      client.handleClientUpdate(updates, false)
      const message = serviceMessages(updates).find(item => item?.action?._ === 'messageActionTopicCreate')
      const change = topicChange(message)
      if (!change || change.data.chatId !== input.chatId) return fail('outcome_unknown')
      await publish(change)
      return { ok: true, chatId: input.chatId, topicId: change.data.topicId, messageId: message.id, title }
    },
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
