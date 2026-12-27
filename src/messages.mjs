import { createHash, randomUUID } from 'node:crypto'
import { randomId as deriveRandomId } from './retry.mjs'
import { BotKeyboard, getMarkedPeerId } from '@mtcute/node'
import Long from 'long'
import { disableMessageCallbacks, hasButtons, hasMessageCallback, validCallbacks } from './button-state.mjs'

const created = 'telegram.message.created'
const edited = 'telegram.message.edited'
const callbackTtlMs = 60_000
const diceEmojis = new Set(['🎲', '🎯', '🏀', '⚽', '🎳', '🎰'])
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
export const identifier = id => Number.isInteger(id) && id > 0 && id <= 0x7fffffff

export function parseChatId(id) {
  if (typeof id !== 'string' || !/^-?[1-9][0-9]{0,15}$/.test(id)) return
  const parsed = Number(id)
  return Number.isSafeInteger(parsed) && String(parsed) === id ? parsed : undefined
}

export function peerId(peer) {
  if (!peer || !['peerUser', 'peerChat', 'peerChannel'].includes(peer._)) return
  const id = getMarkedPeerId(peer)
  if (Number.isSafeInteger(id) && id !== 0) return String(id)
}

function groupForum(message) {
  try { return message.chat.isForum === true } catch { return false }
}

export function topicId(message) {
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

function richSummary(rich) {
  function textOf(node, depth = 0) {
    if (!node || depth > 64) return ''
    if (node._ === 'textPlain') return node.text
    if (node._ === 'textConcat') return (node.texts ?? []).map(item => textOf(item, depth + 1)).join('')
    if (node._ === 'pageCaption') return [node.text, node.credit].map(item => textOf(item, depth + 1)).filter(Boolean).join('\n')
    return textOf(node.text, depth + 1)
  }

  function blockText(block, depth = 0) {
    if (!block || depth > 64) return ''
    const parts = [textOf(block.title), textOf(block.text), textOf(block.author)]
    for (const child of block.blocks ?? block.items ?? []) parts.push(blockText(child, depth + 1))
    if (block.cover) parts.push(blockText(block.cover, depth + 1))
    for (const row of block.rows ?? []) {
      parts.push((row.cells ?? []).map(cell => textOf(cell.text)).filter(Boolean).join('\t'))
    }
    parts.push(textOf(block.caption))
    return parts.filter(Boolean).join('\n')
  }

  const blocks = rich.blocks.map(block => ({ type: block._, text: blockText(block) }))
  return { text: blocks.map(block => block.text).filter(Boolean).join('\n'), blocks }
}

const clip = (value, max) => [...value].slice(0, max).join('')

// What kind of media a message carries, in a few short fields; telegram.message.get returns the rest.
function mediaSummary(media) {
  switch (media?._) {
    case 'messageMediaPhoto': return { media: { type: 'photo' } }
    case 'messageMediaDocument': {
      const attributes = media.document?.attributes ?? []
      const find = name => attributes.find(attribute => attribute._ === name)
      const fileName = find('documentAttributeFilename')?.fileName
      const video = find('documentAttributeVideo')
      const audio = find('documentAttributeAudio')
      const sticker = find('documentAttributeSticker')
      if (sticker) return { media: { type: 'sticker', ...(typeof sticker.alt === 'string' && sticker.alt && { emoji: clip(sticker.alt, 16) }) } }
      if (video?.roundMessage) return { media: { type: 'videoNote' } }
      if (video) return { media: { type: find('documentAttributeAnimated') ? 'animation' : 'video' } }
      if (audio?.voice) return { media: { type: 'voice' } }
      const named = typeof fileName === 'string' && fileName ? { fileName: clip(fileName, 128) } : {}
      return { media: { type: audio ? 'audio' : 'document', ...named } }
    }
    case 'messageMediaGeo':
    case 'messageMediaGeoLive':
    case 'messageMediaVenue': {
      const geo = media.geo?._ === 'geoPoint' ? { location: { latitude: media.geo.lat, longitude: media.geo.long } } : {}
      if (media._ === 'messageMediaVenue') return { media: { type: 'venue', ...(media.title && { title: clip(media.title, 128) }) }, ...geo }
      return { media: { type: media._ === 'messageMediaGeo' ? 'location' : 'liveLocation' }, ...geo }
    }
    case 'messageMediaContact': {
      const name = clip([media.firstName, media.lastName].filter(Boolean).join(' '), 128)
      return { media: { type: 'contact' }, contact: { name, ...(identifierLike(media.userId) && { userId: String(media.userId) }) } }
    }
    case 'messageMediaPoll': {
      const question = typeof media.poll?.question === 'string' ? media.poll.question : media.poll?.question?.text
      return { media: { type: 'poll', ...(question && { title: clip(question, 128) }) } }
    }
    case 'messageMediaToDo': return { media: { type: 'todo' } }
    case undefined: case 'messageMediaEmpty': case 'messageMediaWebPage': case 'messageMediaDice': return {}
    default: return { media: { type: 'other' } }
  }
}
const identifierLike = id => Number.isSafeInteger(Number(id)) && Number(id) > 0

// A bot command at the start of the text, without its @bot suffix and arguments.
function commandOf(raw) {
  const entity = raw.entities?.find(item => item._ === 'messageEntityBotCommand' && item.offset === 0)
  if (!entity || typeof raw.message !== 'string') return
  const command = raw.message.slice(0, entity.length).split('@')[0]
  return /^\/[A-Za-z0-9_]{1,63}$/.test(command) ? command : undefined
}

function snapshot(message, includeEntities) {
  const raw = message?.raw
  if (!raw || !['message', 'messageService'].includes(raw._) || !identifier(raw.id)) return
  const chatId = peerId(raw.peerId)
  const time = new Date(raw.date * 1000)
  if (!chatId || Number.isNaN(time.getTime())) return
  const topic = topicId(message)
  const isService = raw._ === 'messageService'
  const rich = raw.richMessage?._ === 'richMessage' ? richSummary(raw.richMessage) : undefined
  const isRich = raw.richMessage != null
  const isMedia = raw.media != null && !['messageMediaEmpty', 'messageMediaWebPage'].includes(raw.media._)
  const kind = isService ? 'service' : isRich ? 'rich' : isMedia ? 'media' : 'text'
  const sender = peerId(raw.fromId)
  const reply = raw.replyTo
  const output = {
    messageId: raw.id, sentAt: time.toISOString(), outgoing: Boolean(raw.out), kind,
    hasFiles: isRich ? Boolean(raw.richMessage.photos?.length || raw.richMessage.documents?.length) : fileMedia.has(raw.media?._),
    ...(raw.media?._ === 'messageMediaDice' && typeof raw.media.emoticon === 'string' && { dice: { emoji: raw.media.emoticon, value: raw.media.value } }),
    // Telegram moves editDate for hidden edits such as reactions and flags them with editHide.
    ...(raw.editDate && !raw.editHide && { editedAt: new Date(raw.editDate * 1000).toISOString() }),
    ...(sender && { sender: { type: raw.fromId._ === 'peerUser' ? 'user' : 'chat', id: sender } }),
    ...(reply?._ === 'messageReplyHeader' && identifier(reply.replyToMsgId) &&
      (!reply.replyToPeerId || peerId(reply.replyToPeerId) === chatId) && { replyToMessageId: reply.replyToMsgId }),
    ...(!isService && typeof raw.message === 'string' && { text: rich?.text ?? raw.message }),
    ...(!isService && mediaSummary(raw.media)),
    ...(!isService && hasButtons(raw) && { hasButtons: true }),
    ...(raw.fwdFrom && { forwarded: true }),
    ...(!isService && commandOf(raw) && { command: commandOf(raw) }),
    ...(raw.mentioned === true && { mentionsBot: true }),
    ...(includeEntities && rich && { rich: { blocks: rich.blocks } })
  }
  if (includeEntities && !isRich && raw.entities?.length) {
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
  return (telegramMessage, origin, event = created) => {
    const data = snapshot(telegramMessage, false)
    if (!data) return
    const key = JSON.stringify([event, data.chatId, data.message.messageId,
      event === edited && createHash('sha256').update(JSON.stringify([
        data.message.editedAt, data.message.text, telegramMessage.raw.entities, telegramMessage.raw.replyMarkup,
        telegramMessage.raw.richMessage
      ])).digest('hex')])
    if (sent.has(key)) return
    const message = data.message
    // Only new-message events carry the sender's silent flag, and only when it is set.
    if (event === created && telegramMessage.raw.silent === true) message.silent = true
    if (message.text !== undefined) {
      const characters = [...message.text]
      let limit = Math.min(characters.length, 1000)
      while (true) {
        message.text = characters.slice(0, limit).join('')
        if (limit < characters.length) {
          message.length = characters.length
          message.truncated = true
        }
        if (Buffer.byteLength(JSON.stringify({ event, data: { ...data, origin } })) <= maxEventBytes) break
        if (limit === 0) return
        limit = Math.floor(limit / 2)
      }
    }
    const receipt = publish(event, { ...data, origin }, origin === 'telegram')
    sent.add(key)
    if (sent.size > 4096) sent.delete(sent.values().next().value)
    return receipt?.catch?.(error => {
      sent.delete(key)
      throw error
    })
  }
}

const fail = code => ({ ok: false, code })
export function telegramFailure(error, fallback) {
  const reason = error?.text ?? ''
  const wait = /^(?:FLOOD|SLOWMODE)_WAIT_(\d+|%d)$/.exec(reason)
  if (wait) {
    const seconds = Number(error.seconds ?? wait[1])
    return { ...fail('rate_limited'), ...(identifier(seconds) && { retryAfterSeconds: seconds }) }
  }
  if (/^(?:CHAT_WRITE_FORBIDDEN|USER_BANNED_IN_CHANNEL|CHANNEL_PRIVATE|USER_IS_BLOCKED|CHAT_ADMIN_REQUIRED|MESSAGE_DELETE_FORBIDDEN)$/.test(reason)) {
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

export function formatText(text, entities) {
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

// Fields of each inline keyboard button type besides type, text, style and iconCustomEmojiId.
const buttonFields = {
  url: ['url'], callback: ['data'], copy_text: ['copyText'], disabled: [], web_app: ['url'],
  switch_inline_query: ['query'], switch_inline_query_current_chat: ['query'],
  switch_inline_query_chosen_chat: ['query', 'allowUserChats', 'allowBotChats', 'allowGroupChats', 'allowChannelChats']
}
const buttonStyles = { primary: 'bgPrimary', success: 'bgSuccess', danger: 'bgDanger' }
const chosenChatPeers = {
  allowUserChats: ['inlineQueryPeerTypePM'], allowBotChats: ['inlineQueryPeerTypeBotPM'],
  allowGroupChats: ['inlineQueryPeerTypeChat', 'inlineQueryPeerTypeMegagroup'], allowChannelChats: ['inlineQueryPeerTypeBroadcast']
}
const httpsUrl = value => typeof value === 'string' && value.length > 0 && value.length <= 2048 && /^https:\/\/[^\s]+$/.test(value)
const inlineQuery = value => typeof value === 'string' && [...value].length <= 256

function inlineButton(button) {
  const { type, text, style, iconCustomEmojiId, ...fields } = button ?? {}
  if (!Object.hasOwn(buttonFields, type) || typeof text !== 'string' || !text ||
      !Object.keys(fields).every(key => buttonFields[type].includes(key))) throw Error()
  if (style !== undefined && !Object.hasOwn(buttonStyles, style)) throw Error()
  if (iconCustomEmojiId !== undefined && (typeof iconCustomEmojiId !== 'string' || !/^[1-9][0-9]{0,19}$/.test(iconCustomEmojiId) ||
      BigInt(iconCustomEmojiId) > 0x7fffffffffffffffn)) throw Error()
  const options = style === undefined && iconCustomEmojiId === undefined ? undefined : { style: {
    ...(style !== undefined && { [buttonStyles[style]]: true }),
    ...(iconCustomEmojiId !== undefined && { icon: Long.fromString(iconCustomEmojiId) })
  } }
  switch (type) {
    case 'url':
      if (typeof fields.url !== 'string' || !fields.url) throw Error()
      return BotKeyboard.url(text, fields.url, options)
    case 'callback':
      if (typeof fields.data !== 'string' || !fields.data || Buffer.byteLength(fields.data) > 64) throw Error()
      return BotKeyboard.callback(text, fields.data, options)
    case 'copy_text':
      if (typeof fields.copyText !== 'string' || !fields.copyText || [...fields.copyText].length > 256) throw Error()
      return BotKeyboard.copy({ text, copyText: fields.copyText, ...options })
    case 'disabled':
      return BotKeyboard.disabled(text, options)
    case 'web_app':
      if (!httpsUrl(fields.url)) throw Error()
      return BotKeyboard.webView(text, fields.url, options)
    case 'switch_inline_query':
    case 'switch_inline_query_current_chat':
      if (!inlineQuery(fields.query)) throw Error()
      return BotKeyboard.switchInline(text, { ...options, query: fields.query, currentChat: type === 'switch_inline_query_current_chat' })
    default: {
      const { query = '', ...allowed } = fields
      const peers = Object.entries(allowed).flatMap(([key, value]) => {
        if (typeof value !== 'boolean') throw Error()
        return value ? chosenChatPeers[key] : []
      })
      if (!inlineQuery(query) || !peers.length) throw Error()
      return BotKeyboard.switchInline(text, { ...options, query, peerTypes: peers.map(_ => ({ _ })) })
    }
  }
}

export function inlineButtons(buttons, clear = false) {
  if (buttons === undefined) return
  if (!Array.isArray(buttons) || buttons.length > 20) throw Error()
  if (buttons.length === 0 && !clear) return
  return BotKeyboard.inline(buttons.map(row => {
    if (!Array.isArray(row) || row.length < 1 || row.length > 8) throw Error()
    return row.map(inlineButton)
  }))
}

export function createMessageMethods(client, publish, { botId, emit = () => {}, describeAttachments = () => [] } = {}) {
  const callbacks = new Map()
  const deletions = new Map()

  function validAddress(address) {
    return parseChatId(address?.chatId) !== undefined &&
      (address.topicId === undefined || identifier(address.topicId))
  }

  async function findMany(address, ids) {
    if (!validAddress(address) || ids.some(id => !identifier(id))) return []
    const messages = await client.getMessages(Number(address.chatId), ids)
    const matches = new Map()
    for (const found of messages) {
      if (peerId(found?.raw.peerId) !== address.chatId) continue
      if (address.topicId !== undefined && topicId(found) !== address.topicId) continue
      matches.set(found.raw.id, found)
    }
    return ids.map(id => matches.get(id))
  }

  async function find(address, id) {
    const [found] = await findMany(address, [id])
    return found
  }

  function resultFor(found) {
    const normalized = snapshot(found, true)
    if (!normalized) return
    const { message, ...fields } = normalized
    const attachments = describeAttachments(found)
    if (attachments.length) message.attachments = attachments
    return { ok: true, message: { ...fields, ...message } }
  }

  async function prepareSend(address) {
    if (!validAddress(address) ||
        (address.replyToMessageId !== undefined && !identifier(address.replyToMessageId))) return fail('invalid_input')
    const chat = Number(address.chatId)
    let replyId = address.replyToMessageId
    let topic = address.topicId
    try {
      if (replyId !== undefined) {
        const message = await find(address, replyId)
        if (!message) return fail('message_unavailable')
        topic ??= topicId(message)
      } else if (topic === 1) {
        const peer = await client.getChat(chat)
        if (String(peer.id) !== address.chatId || !peer.isForum) return fail('message_unavailable')
      } else if (topic !== undefined) {
        const root = await find(address, topic)
        if (root?.raw.action?._ !== 'messageActionTopicCreate') return fail('message_unavailable')
        replyId = topic
      }
    } catch (error) {
      return telegramFailure(error, 'message_unavailable')
    }
    const threadId = topic && topic !== 1 && topic !== replyId ? topic : undefined
    return { ok: true, chat, topicId: topic, options: { replyTo: replyId, threadId } }
  }

  async function resolveMessage(address) {
    if (!validAddress(address) || !identifier(address.messageId)) return fail('invalid_input')
    try {
      const found = await find(address, address.messageId)
      if (!found) return fail('message_unavailable')
      return { ok: true, chat: Number(address.chatId), found, topicId: topicId(found) }
    } catch (error) {
      return telegramFailure(error, 'message_unavailable')
    }
  }

  async function prepareEdit(address) {
    const target = await resolveMessage(address)
    if (!target.ok) return target
    const { raw } = target.found
    return raw._ === 'message' && raw.out ? target : fail('message_unavailable')
  }

  async function complete(address, found, topic, event, publishResult) {
    if (peerId(found?.raw.peerId) !== address.chatId ||
        (event === edited && found.raw.id !== address.messageId)) return fail('outcome_unknown')
    // A short response can omit the forum flag, including replies to a topic's root.
    if (topic !== undefined && topicId(found) !== topic) {
      found = await find({ ...address, topicId: topic }, found.raw.id)
    }
    const result = resultFor(found)
    if (!result) return fail('outcome_unknown')
    if (typeof publishResult === 'function') publishResult(found)
    else if (publishResult) publish(found, 'pappai', event)
    return result
  }

  function deleted(address, origin) {
    // IDs in basic groups and private chats share the same sequence.
    const scope = Number(address.chatId) < -1e12 ? address.chatId : ''
    const key = scope + '/' + address.messageId
    const rank = address.topicId !== undefined ? 2 : address.chatId !== undefined ? 1 : 0
    const previousRank = deletions.get(key)
    if ((previousRank ?? -1) >= rank) return
    const receipt = address.chatId === undefined
      ? emit('telegram.message.deletedUnresolved', { messageId: address.messageId }, origin === 'telegram')
      : emit('telegram.message.deleted', { ...address, occurredAt: new Date().toISOString(), origin }, origin === 'telegram')
    deletions.set(key, rank)
    if (deletions.size > 4096) deletions.delete(deletions.keys().next().value)
    return receipt?.catch?.(error => {
      if (deletions.get(key) === rank) {
        if (previousRank === undefined) deletions.delete(key)
        else deletions.set(key, previousRank)
      }
      throw error
    })
  }

  async function recordCallback(query) {
    const raw = query?.raw
    if (raw?._ !== 'updateBotCallbackQuery') return
    const chatId = peerId(raw.peer)
    if (!chatId || !identifier(raw.msgId) || !Number.isSafeInteger(raw.userId)) return
    const now = Date.now()
    const address = { chatId, messageId: raw.msgId }
    const found = await find(address, raw.msgId).catch(() => undefined)
    const topic = found && topicId(found)
    if (Date.now() >= now + callbackTtlMs) return
    if (topic !== undefined) address.topicId = topic
    for (const [id, entry] of callbacks) {
      if (entry.expiresAt <= now) callbacks.delete(id)
    }
    if (callbacks.size >= 4096) callbacks.delete(callbacks.keys().next().value)
    const callbackId = randomUUID()
    callbacks.set(callbackId, { address, nativeId: query.id, expiresAt: now + callbackTtlMs })
    const nativeId = raw.queryId?.toString()
    const queryKey = /^-?\d{1,20}$/.test(nativeId) ? createHash('sha256')
      .update(JSON.stringify(['telegram.callback', botId, nativeId])).digest('hex') : undefined
    const data = { queryKey, matchesButton: hasMessageCallback(found?.raw, query.data) }
    if (query.data instanceof Uint8Array && query.data.byteLength <= 64) {
      data.dataBase64 = Buffer.from(query.data).toString('base64')
      try { data.data = new TextDecoder('utf-8', { fatal: true }).decode(query.data) } catch { /* Binary data. */ }
    }
    try {
      await emit('telegram.callback.received', {
        ...address, ...data, callbackId, userId: String(raw.userId), receivedAt: new Date(now).toISOString()
      }, true)
    } catch (error) {
      callbacks.delete(callbackId)
      throw error
    }
  }

  const completeSend = (address, message, topic, publishResult = true) => complete(address, message, topic, created, publishResult)
  const completeEdit = (address, message, topic) => complete(address, message, topic, edited, true)
  const randomId = (operation, address, context, payload) => deriveRandomId(botId, operation, address, context, payload)

  return {
    find, findMany, prepareSend, prepareEdit, resolveMessage, completeSend, completeEdit, randomId,
    async handleUpdate({ name, data }) {
      if (name === 'new_message' && !data.isScheduled) return publish(data, 'telegram')
      if (name === 'edit_message' && !data.isScheduled && !data.raw?.editHide) return publish(data, 'telegram', edited)
      if (name === 'callback_query') return recordCallback(data)
      if (name === 'delete_message') {
        const chatId = data.channelId == null ? undefined : String(data.channelId)
        for (const messageId of data.messageIds) {
          if (identifier(messageId)) await deleted({ messageId, ...(chatId !== undefined && { chatId }) }, 'telegram')
        }
      }
    },
    async get(address) {
      if (!validAddress(address) || !identifier(address.messageId)) return fail('invalid_input')
      try {
        return resultFor(await find(address, address.messageId)) ?? fail('message_unavailable')
      } catch (error) {
        return telegramFailure(error, 'message_unavailable')
      }
    },
    async send(address, context) {
      const destination = await prepareSend(address)
      if (!destination.ok) return destination
      let text, replyMarkup, id
      try {
        text = formatText(address.text, address.entities)
        replyMarkup = inlineButtons(address.buttons)
        id = randomId('send', { ...address, topicId: destination.topicId }, context, { text, replyMarkup })
      } catch {
        return fail('invalid_input')
      }
      try {
        const timeout = AbortSignal.timeout(20_000)
        const abortSignal = context?.signal ? AbortSignal.any([context.signal, timeout]) : timeout
        abortSignal.throwIfAborted()
        const result = await client.sendText(destination.chat, text, {
          ...destination.options, replyMarkup, randomId: id, abortSignal
        })
        return await completeSend(address, result, destination.topicId)
      } catch (error) {
        return telegramFailure(error, 'outcome_unknown')
      }
    },
    async sendDice(address, context) {
      const destination = await prepareSend(address)
      if (!destination.ok) return destination
      const emoji = address.emoji ?? '🎲'
      if (!diceEmojis.has(emoji)) return fail('invalid_input')
      let id
      try {
        id = randomId('sendDice', { ...address, topicId: destination.topicId }, context, { emoji })
      } catch {
        return fail('invalid_input')
      }
      try {
        const result = await client.sendMedia(destination.chat, { type: 'dice', emoji }, {
          ...destination.options, randomId: id, abortSignal: AbortSignal.timeout(20_000)
        })
        return await completeSend(address, result, destination.topicId)
      } catch (error) {
        return telegramFailure(error, 'outcome_unknown')
      }
    },
    async edit(address, context) {
      const target = await prepareEdit(address)
      if (!target.ok) return target
      const raw = target.found.raw
      if (raw.richMessage || (raw.media && !['messageMediaEmpty', 'messageMediaWebPage'].includes(raw.media._))) {
        return fail('message_unavailable')
      }
      const { text, entities, buttons } = address
      if ((text === undefined && buttons === undefined) || (text === undefined && entities !== undefined)) {
        return fail('invalid_input')
      }
      let params
      try {
        params = { chatId: target.chat, message: address.messageId,
          text: text === undefined ? undefined : formatText(text, entities),
          replyMarkup: buttons === undefined ? raw.replyMarkup : inlineButtons(buttons, true) }
      } catch {
        return fail('invalid_input')
      }
      try {
        context?.signal?.throwIfAborted()
        const result = await client.editMessage(params)
        return await completeEdit(address, result, target.topicId)
      } catch (error) {
        if (error?.text === 'MESSAGE_NOT_MODIFIED') return resultFor(target.found)
        return telegramFailure(error, 'outcome_unknown')
      }
    },
    async disableCallbacks(address, context) {
      if (!validCallbacks(address?.callbacks)) return fail('invalid_input')
      const target = await prepareEdit(address)
      if (!target.ok) return target
      try {
        const changes = await disableMessageCallbacks(client, target.found.raw, address.callbacks)
        if (!changes) return { ok: true }
        context?.signal?.throwIfAborted()
        const result = await client.editMessage({ chatId: target.chat, message: address.messageId, ...changes })
        const edited = await completeEdit(address, result, target.topicId)
        return edited.ok ? { ok: true } : edited
      } catch (error) {
        if (error?.text === 'MESSAGE_NOT_MODIFIED') return { ok: true }
        return telegramFailure(error, 'outcome_unknown')
      }
    },
    async delete(address) {
      const target = await resolveMessage(address)
      if (!target.ok) return target
      try {
        await client.deleteMessagesById(target.chat, [address.messageId], { revoke: true })
      } catch (error) {
        const failure = telegramFailure(error, 'outcome_unknown')
        if (failure.code !== 'outcome_unknown') return failure
      }
      try {
        // mtcute resolves without exposing the deletion receipt. Confirm the message is gone.
        const [remaining] = await client.getMessages(target.chat, [address.messageId])
        if (remaining !== null) return fail('outcome_unknown')
      } catch {
        return fail('outcome_unknown')
      }
      deleted({ chatId: address.chatId, messageId: address.messageId,
        ...(target.topicId !== undefined && { topicId: target.topicId }) }, 'pappai')
      return { ok: true }
    },
    async answerCallback(address) {
      if (!validAddress(address) || !identifier(address.messageId) || typeof address.callbackId !== 'string' ||
          (address.text !== undefined && (typeof address.text !== 'string' || [...address.text].length > 200)) ||
          (address.alert !== undefined && typeof address.alert !== 'boolean')) return fail('invalid_input')
      const entry = callbacks.get(address.callbackId)
      if (!entry || entry.expiresAt <= Date.now()) return fail('callback_expired')
      if (entry.address.chatId !== address.chatId || entry.address.messageId !== address.messageId ||
          (address.topicId !== undefined && entry.address.topicId !== address.topicId)) return fail('message_unavailable')
      callbacks.delete(address.callbackId)
      try {
        await client.answerCallbackQuery(entry.nativeId, { text: address.text, alert: address.alert, cacheTime: 0 })
        return { ok: true }
      } catch (error) {
        if (['QUERY_ID_INVALID', 'BOT_RESPONSE_TIMEOUT'].includes(error?.text)) return fail('callback_expired')
        return telegramFailure(error, 'outcome_unknown')
      }
    }
  }
}
