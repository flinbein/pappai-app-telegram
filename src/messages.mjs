import { BotKeyboard, getMarkedPeerId } from '@mtcute/node'

const created = 'telegram.message.created'
const maxEventBytes = 10 * 1024
const fileMedia = new Set([
  'messageMediaPhoto', 'messageMediaDocument', 'messageMediaPaidMedia'
])
const entityNames = {
  bold: 'messageEntityBold', italic: 'messageEntityItalic', underline: 'messageEntityUnderline',
  strikethrough: 'messageEntityStrike', spoiler: 'messageEntitySpoiler', code: 'messageEntityCode',
  pre: 'messageEntityPre', textLink: 'messageEntityTextUrl'
}
const entityTypes = new Map(Object.entries(entityNames).map(([name, raw]) => [raw, name]))
const identifier = id => Number.isInteger(id) && id > 0 && id <= 0x7fffffff

function parseChatId(id) {
  if (typeof id !== 'string' || !/^-?[1-9][0-9]{0,15}$/.test(id)) return
  const parsed = Number(id)
  return Number.isSafeInteger(parsed) && String(parsed) === id ? parsed : undefined
}

function peerId(peer) {
  if (!peer || !['peerUser', 'peerChat', 'peerChannel'].includes(peer._)) return
  const id = getMarkedPeerId(peer)
  if (Number.isSafeInteger(id) && id !== 0) return String(id)
}

function groupForum(message) {
  try { return message.chat.isForum === true } catch { return false }
}

function topicId(message) {
  const { raw } = message
  if (raw.replyTo?._ === 'messageReplyHeader' && raw.replyTo.forumTopic === true) {
    // Bot forums in private chats also provide an explicit forum flag.
    const reply = raw.replyTo
    if (reply.replyToPeerId && peerId(reply.replyToPeerId) !== peerId(raw.peerId)) return
    const id = reply.replyToTopId ?? reply.replyToMsgId
    return identifier(id) ? id : undefined
  }
  if (!groupForum(message)) return
  if (raw.action?._ === 'messageActionTopicCreate') return raw.id
  // A top ID without a forum flag can be an ordinary thread and gives no topic guarantee.
  if (raw.replyTo?.replyToTopId !== undefined || raw.replyTo?.replyToPeerId !== undefined) return
  return 1
}

function snapshot(message, includeEntities) {
  const raw = message?.raw
  if (!raw || !['message', 'messageService'].includes(raw._) || !identifier(raw.id)) return
  const chatId = peerId(raw.peerId)
  const time = new Date(raw.date * 1000)
  if (!chatId || Number.isNaN(time.getTime())) return
  const topic = topicId(message)
  const isService = raw._ === 'messageService'
  const isRich = raw.richMessage != null
  const isMedia = raw.media != null && !['messageMediaEmpty', 'messageMediaWebPage'].includes(raw.media._)
  const kind = isService ? 'service' : isRich ? 'rich' : isMedia ? 'media' : 'text'
  const sender = peerId(raw.fromId)
  const reply = raw.replyTo
  const output = {
    messageId: raw.id, sentAt: time.toISOString(), outgoing: Boolean(raw.out), kind,
    ...(!isRich && { hasFiles: fileMedia.has(raw.media?._) }),
    ...(raw.editDate && { editedAt: new Date(raw.editDate * 1000).toISOString() }),
    ...(sender && { sender: { type: raw.fromId._ === 'peerUser' ? 'user' : 'chat', id: sender } }),
    ...(reply?._ === 'messageReplyHeader' && identifier(reply.replyToMsgId) &&
      (!reply.replyToPeerId || peerId(reply.replyToPeerId) === chatId) && { replyToMessageId: reply.replyToMsgId }),
    ...(!isService && typeof raw.message === 'string' && { text: raw.message })
  }
  if (includeEntities && raw.entities?.length) {
    const entities = raw.entities.flatMap(entity => {
      const type = entityTypes.get(entity._)
      if (!type) return []
      const { offset, length, url, language } = entity
      return [{ type, offset, length, ...(url !== undefined && { url }), ...(language !== undefined && { language }) }]
    })
    if (entities.length) output.entities = entities
  }
  return { chatId, ...(topic !== undefined && { topicId: topic }), message: output }
}

export function createMessagePublisher(publish) {
  const sent = new Set()
  return (telegramMessage, origin) => {
    const data = snapshot(telegramMessage, false)
    if (!data) return
    const key = data.chatId + '/' + data.message.messageId
    if (sent.has(key)) return
    const message = data.message
    if (message.text !== undefined) {
      const characters = [...message.text]
      let limit = Math.min(characters.length, 1000)
      while (true) {
        message.text = characters.slice(0, limit).join('')
        if (limit < characters.length) {
          message.length = characters.length
          message.truncated = true
        }
        if (Buffer.byteLength(JSON.stringify({ event: created, data: { ...data, origin } })) <= maxEventBytes) break
        if (limit === 0) return
        limit = Math.floor(limit / 2)
      }
    }
    publish(created, { ...data, origin })
    sent.add(key)
    if (sent.size > 4096) sent.delete(sent.values().next().value)
  }
}

const fail = code => ({ ok: false, code })
function telegramFailure(error, fallback) {
  const reason = error?.text ?? ''
  const wait = /^(?:FLOOD|SLOWMODE)_WAIT_(\d+)$/.exec(reason)
  if (wait) return { ...fail('rate_limited'), retryAfterSeconds: Number(wait[1]) }
  if (/^(?:CHAT_WRITE_FORBIDDEN|USER_BANNED_IN_CHANNEL|CHANNEL_PRIVATE|USER_IS_BLOCKED|CHAT_ADMIN_REQUIRED)$/.test(reason)) {
    return fail('telegram_forbidden')
  }
  if (['PEER_ID_INVALID', 'CHANNEL_INVALID', 'MtPeerNotFoundError'].includes(reason || error?.name)) {
    return fail('peer_unavailable')
  }
  if (/^(?:MESSAGE_ID_INVALID|MSG_ID_INVALID|REPLY_MESSAGE_ID_INVALID|TOPIC_DELETED|TOPIC_CLOSED)$/.test(reason)) {
    return fail('message_unavailable')
  }
  return fail(fallback)
}

function splitsPair(text, index) {
  return index > 0 && index < text.length &&
    /[\uD800-\uDBFF]/.test(text[index - 1]) && /[\uDC00-\uDFFF]/.test(text[index])
}

function formatText(text, entities) {
  if (typeof text !== 'string' || text.length === 0 || [...text].length > 4096) throw Error()
  if (entities === undefined) return text
  if (!Array.isArray(entities) || entities.length > 100) throw Error()
  return { text, entities: entities.map(({ type, offset, length, url, language }) => {
    const tag = Object.hasOwn(entityNames, type) ? entityNames[type] : undefined
    const end = offset + length
    if (!tag || !Number.isSafeInteger(offset) || offset < 0 ||
        !Number.isSafeInteger(length) || length < 1 || end > text.length ||
        splitsPair(text, offset) || splitsPair(text, end)) throw Error()
    const result = { _: tag, offset, length }
    if (type === 'textLink') {
      if (typeof url !== 'string' || !url) throw Error()
      result.url = url
    }
    if (type === 'pre') result.language = typeof language === 'string' ? language : ''
    return result
  }) }
}

function inlineButtons(buttons) {
  if (buttons === undefined) return
  if (!Array.isArray(buttons) || buttons.length > 20) throw Error()
  if (buttons.length === 0) return
  return BotKeyboard.inline(buttons.map(row => {
    if (!Array.isArray(row) || row.length < 1 || row.length > 8) throw Error()
    return row.map(({ type, text, data, url }) => {
      if (typeof text !== 'string' || !text) throw Error()
      if (type === 'url' && typeof url === 'string' && url.length) return BotKeyboard.url(text, url)
      if (type !== 'callback' || typeof data !== 'string' || !data || Buffer.byteLength(data) > 64) throw Error()
      return BotKeyboard.callback(text, data)
    })
  }))
}

export function createMessageMethods(client, publish) {
  async function find(address, id) {
    const [found] = await client.getMessages(Number(address.chatId), [id])
    if (found?.raw.id !== id || peerId(found.raw.peerId) !== address.chatId) return
    if (address.topicId !== undefined && topicId(found) !== address.topicId) return
    return found
  }

  return {
    async get(address) {
      if (parseChatId(address?.chatId) === undefined || !identifier(address.messageId) ||
          (address.topicId !== undefined && !identifier(address.topicId))) return fail('invalid_input')
      try {
        const found = await find(address, address.messageId)
        const normalized = snapshot(found, true)
        if (!normalized) return fail('message_unavailable')
        const { message, ...fields } = normalized
        return { ok: true, message: { ...fields, ...message } }
      } catch (error) {
        return telegramFailure(error, 'message_unavailable')
      }
    },
    async send(address) {
      const numericChat = parseChatId(address?.chatId)
      if (numericChat === undefined || (address.topicId !== undefined && !identifier(address.topicId)) ||
          (address.replyToMessageId !== undefined && !identifier(address.replyToMessageId))) return fail('invalid_input')
      let formatted, markup
      try {
        formatted = formatText(address.text, address.entities)
        markup = inlineButtons(address.buttons)
      } catch {
        return fail('invalid_input')
      }
      let replyId = address.replyToMessageId
      let topic = address.topicId
      try {
        if (replyId !== undefined) {
          const message = await find(address, replyId)
          if (!message) return fail('message_unavailable')
          topic = topic ?? topicId(message)
        } else if (topic === 1) {
          const chat = await client.getChat(numericChat)
          if (String(chat.id) !== address.chatId || !chat.isForum) return fail('message_unavailable')
        } else if (topic !== undefined) {
          const root = await find(address, topic)
          if (root?.raw.action?._ !== 'messageActionTopicCreate') return fail('message_unavailable')
          replyId = topic
        }
      } catch (error) {
        return telegramFailure(error, 'message_unavailable')
      }
      const threadId = topic && topic !== 1 && topic !== replyId ? topic : undefined
      try {
        let result = await client.sendText(numericChat, formatted, {
          replyTo: replyId, threadId, replyMarkup: markup, abortSignal: AbortSignal.timeout(20_000)
        })
        if (peerId(result?.raw.peerId) !== address.chatId) return fail('outcome_unknown')
        // A short send response may lack a forum flag, notably for a direct reply to the topic root.
        if (topic !== undefined && topicId(result) !== topic) {
          result = await find({ ...address, topicId: topic }, result.raw.id)
        }
        const normalized = snapshot(result, true)
        if (!normalized) return fail('outcome_unknown')
        publish(result, 'pappai')
        const { message, ...fields } = normalized
        return { ok: true, message: { ...fields, ...message } }
      } catch (error) {
        return telegramFailure(error, 'outcome_unknown')
      }
    }
  }
}
