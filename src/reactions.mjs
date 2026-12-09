import Long from 'long'
import { identifier, parseChatId, peerId, telegramFailure } from './messages.mjs'

const actorEvent = 'telegram.message.reactionChanged'
const countEvent = 'telegram.message.reactionCountsChanged'
const eventByteLimit = 10 * 1024
const actorTypes = new Map([['peerUser', 'user'], ['peerChat', 'chat'], ['peerChannel', 'channel']])
const unavailable = new Set(['REACTION_INVALID', 'REACTION_EMPTY', 'REACTIONS_TOO_MANY', 'REACTIONS_COUNT_INVALID',
  'CUSTOM_REACTIONS_TOO_MANY', 'DOCUMENT_INVALID', 'PREMIUM_ACCOUNT_REQUIRED'])

const fail = code => ({ ok: false, code })
const hasOnlyKeys = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).every(key => keys.includes(key))

function parseReaction(reaction) {
  if (reaction === null) return null
  if (reaction?.type === 'emoji' && hasOnlyKeys(reaction, ['type', 'emoji'])) {
    const { emoji } = reaction
    if (typeof emoji === 'string' && emoji.length <= 32 && !/\s/.test(emoji) &&
        /^(?:\p{RGI_Emoji}|\p{Extended_Pictographic})$/v.test(emoji)) {
      return { _: 'reactionEmoji', emoticon: emoji }
    }
  }
  if (reaction?.type === 'customEmoji' && hasOnlyKeys(reaction, ['type', 'customEmojiId'])) {
    const { customEmojiId } = reaction
    if (typeof customEmojiId === 'string' && /^-?[1-9][0-9]{0,18}$/.test(customEmojiId)) {
      const documentId = Long.fromString(customEmojiId)
      if (documentId.toString() === customEmojiId) return { _: 'reactionCustomEmoji', documentId }
    }
  }
}

function normalizeReaction(reaction) {
  if (reaction._ === 'reactionEmoji') {
    const emoji = reaction.emoticon
    if (typeof emoji === 'string' && emoji.length > 0 && emoji.length <= 32) return { type: 'emoji', emoji }
  }
  if (reaction._ === 'reactionCustomEmoji') return { type: 'customEmoji', customEmojiId: reaction.documentId.toString() }
  if (reaction._ === 'reactionPaid') return { type: 'paid' }
}

function bytes(data) {
  return Buffer.byteLength(JSON.stringify(data))
}

function boundedCounts(address, reactions) {
  const complete = { ...address, reactions }
  if (bytes({ event: countEvent, data: complete }) <= eventByteLimit) return complete
  const result = { ...address, reactions: [], totalReactionTypes: reactions.length }
  let length = bytes({ event: countEvent, data: result })
  for (const reaction of reactions) {
    length += bytes(reaction) + Number(result.reactions.length > 0)
    if (length > eventByteLimit) break
    result.reactions.push(reaction)
  }
  return result
}

export function createReactionMethods(client, { resolveMessage, emit }) {
  return {
    async setReaction(data, context) {
      if (!hasOnlyKeys(data, ['chatId', 'topicId', 'messageId', 'reaction', 'big']) ||
          parseChatId(data.chatId) === undefined || !identifier(data.messageId) ||
          (data.topicId !== undefined && !identifier(data.topicId)) ||
          (data.big !== undefined && typeof data.big !== 'boolean')) return fail('invalid_input')
      const reaction = parseReaction(data.reaction)
      if (reaction === undefined) return fail('invalid_input')
      const target = await resolveMessage(data)
      if (!target.ok) return target

      try {
        const peer = await client.resolvePeer(target.chat)
        const timeout = AbortSignal.timeout(20_000)
        const abortSignal = context?.signal ? AbortSignal.any([timeout, context.signal]) : timeout
        abortSignal.throwIfAborted()
        const updates = await client.call({
          _: 'messages.sendReaction', peer, msgId: data.messageId,
          // Telegram clears the reaction when the optional vector is omitted.
          ...(reaction && { reaction: [reaction], ...(data.big && { big: true }) })
        }, { abortSignal })
        client.handleClientUpdate(updates, true)
        return { ok: true }
      } catch (error) {
        if (error?.text === 'MESSAGE_NOT_MODIFIED') return { ok: true }
        if (unavailable.has(error?.text)) return fail('reaction_unavailable')
        return telegramFailure(error, 'outcome_unknown')
      }
    },

    async handleUpdate(update) {
      const actorChange = update._ === 'updateBotMessageReaction'
      if (!actorChange && update._ !== 'updateBotMessageReactions') return
      const chatId = peerId(update.peer)
      const messageId = update.msgId
      if (!chatId || !identifier(messageId) || !identifier(update.date)) return
      const address = { chatId, messageId }
      const target = await resolveMessage(address)
      if (target.ok && identifier(target.topicId)) address.topicId = target.topicId
      address.occurredAt = new Date(update.date * 1000).toISOString()

      if (actorChange) {
        const id = peerId(update.actor)
        if (!id) return
        return emit(actorEvent, {
          ...address, actor: { type: actorTypes.get(update.actor._), id },
          oldReactions: update.oldReactions.map(normalizeReaction).filter(Boolean),
          newReactions: update.newReactions.map(normalizeReaction).filter(Boolean)
        }, true)
      }
      const reactions = []
      for (const { reaction: raw, count } of update.reactions) {
        const reaction = normalizeReaction(raw)
        if (reaction) reactions.push({ reaction, count })
      }
      return emit(countEvent, boundedCounts(address, reactions), true)
    }
  }
}
