import assert from 'node:assert/strict'
import test from 'node:test'
import Long from 'long'
import { createMessageMethods } from '../src/messages.mjs'

const chatId = '-1000000000042'
const peer = { _: 'peerChannel', channelId: 42 }
const address = { chatId, topicId: 9, messageId: 17 }
const occurredAt = '2023-11-14T22:13:20.000Z'
const actorReaction = {
  _: 'updateBotMessageReaction', peer, msgId: 17, date: 1_700_000_000, qts: 15,
  actor: { _: 'peerChannel', channelId: 88 },
  oldReactions: [{ _: 'reactionEmoji', emoticon: '👍' }], newReactions: []
}

async function setup({ readError, callError } = {}) {
  const { createReactionMethods } = await import('../src/reactions.mjs')
  const calls = []
  const events = []
  const inputPeer = { _: 'inputPeerChannel', channelId: 42, accessHash: Long.ONE }
  const client = {
    async getMessages(chat, ids) {
      assert.equal(chat, Number(chatId))
      assert.deepEqual(ids, [17])
      if (readError) throw readError
      return [{ raw: { _: 'message', id: 17, peerId: peer,
        replyTo: { _: 'messageReplyHeader', forumTopic: true, replyToTopId: 9, replyToMsgId: 16 } } }]
    },
    async resolvePeer(chat) {
      assert.equal(chat, Number(chatId))
      return inputPeer
    },
    async call(request) {
      calls.push(request)
      if (callError) throw callError
      return { _: 'updates', updates: [], users: [], chats: [], date: 1_700_000_000, seq: 5 }
    },
    handleClientUpdate() {}
  }
  const { resolveMessage } = createMessageMethods(client)
  const methods = createReactionMethods(client, { resolveMessage, emit: (...args) => { events.push(args) } })
  return { ...methods, inputPeer, calls, events }
}

test('one emoji sets or replaces the bot reaction; null omits the native reaction vector', async () => {
  const { setReaction, calls, inputPeer } = await setup()
  assert.deepEqual(await setReaction({ ...address, reaction: { type: 'emoji', emoji: '👍' }, big: true }), { ok: true })
  assert.deepEqual(await setReaction({ ...address, reaction: { type: 'customEmoji', customEmojiId: '-9223372036854775808' } }), { ok: true })
  assert.deepEqual(await setReaction({ ...address, reaction: null }), { ok: true })
  assert.deepEqual(calls, [
    { _: 'messages.sendReaction', peer: inputPeer, msgId: 17, reaction: [{ _: 'reactionEmoji', emoticon: '👍' }], big: true },
    { _: 'messages.sendReaction', peer: inputPeer, msgId: 17, reaction: [{ _: 'reactionCustomEmoji', documentId: Long.MIN_VALUE }] },
    { _: 'messages.sendReaction', peer: inputPeer, msgId: 17 }
  ])
})

test('reaction validation prevents mutations outside the verified topic or with invalid input', async () => {
  const { setReaction, calls } = await setup()
  assert.deepEqual(await setReaction({ ...address, topicId: 10, reaction: null }), { ok: false, code: 'message_unavailable' })
  for (const data of [address, { ...address, reaction: { type: 'paid' } },
    { ...address, reaction: { type: 'emoji', emoji: '👍👍' } },
    { ...address, reaction: { type: 'customEmoji', customEmojiId: '9223372036854775808' } },
    { ...address, reaction: null, big: 'true' }]) {
    assert.deepEqual(await setReaction(data), { ok: false, code: 'invalid_input' })
  }
  assert.deepEqual(calls, [])
})

test('Telegram already having the desired reaction is success, while unavailable reactions are reported', async () => {
  const data = { ...address, reaction: { type: 'emoji', emoji: '👍' } }
  const unchanged = await setup({ callError: { text: 'MESSAGE_NOT_MODIFIED' } })
  const rejected = await setup({ callError: { text: 'REACTION_INVALID' } })
  assert.deepEqual(await unchanged.setReaction(data), { ok: true })
  assert.deepEqual(await rejected.setReaction(data), { ok: false, code: 'reaction_unavailable' })
})

test('actor changes retain the actor and old/new lists including removal and exact custom IDs', async () => {
  const { handleUpdate, events } = await setup()
  await handleUpdate(actorReaction)
  await handleUpdate({ ...actorReaction, actor: { _: 'peerUser', userId: 99 }, oldReactions: [],
    newReactions: [{ _: 'reactionCustomEmoji', documentId: Long.MAX_VALUE }] })
  assert.deepEqual(events, [
    ['telegram.message.reactionChanged', { ...address, occurredAt, actor: { type: 'channel', id: '-1000000000088' },
      oldReactions: [{ type: 'emoji', emoji: '👍' }], newReactions: [] }, true],
    ['telegram.message.reactionChanged', { ...address, occurredAt, actor: { type: 'user', id: '99' },
      oldReactions: [], newReactions: [{ type: 'customEmoji', customEmojiId: '9223372036854775807' }] }, true]
  ])
})

test('anonymous reaction counts publish without an actor or a topic guess when the message cannot be read', async () => {
  const { handleUpdate, events } = await setup({ readError: { text: 'MESSAGE_ID_INVALID' } })
  const raw = { _: 'updateBotMessageReactions', peer, msgId: 17, date: 1_700_000_000, qts: 16,
    reactions: [{ _: 'reactionCount', reaction: { _: 'reactionEmoji', emoticon: '⭐' }, count: 2 },
      { _: 'reactionCount', reaction: { _: 'reactionPaid' }, count: 6 }] }
  await handleUpdate(raw)
  await handleUpdate({ ...raw, _: 'updateMessageReactions', topMsgId: 55 })
  assert.deepEqual(events, [
    ['telegram.message.reactionCountsChanged', { chatId, messageId: 17, occurredAt,
      reactions: [{ reaction: { type: 'emoji', emoji: '⭐' }, count: 2 }, { reaction: { type: 'paid' }, count: 6 }] }, true]
  ])
})

test('oversized anonymous counts retain a prefix and report the full number of types', async () => {
  const { handleUpdate, events } = await setup()
  await handleUpdate({ _: 'updateBotMessageReactions', peer, msgId: 17, date: 1_700_000_000, qts: 16,
    reactions: Array.from({ length: 300 }, (_, index) => ({ _: 'reactionCount', count: 11,
      reaction: { _: 'reactionCustomEmoji', documentId: Long.MIN_VALUE.add(index) } })) })
  const [[event, data, ack]] = events
  assert.equal(event, 'telegram.message.reactionCountsChanged')
  assert.equal(ack, true)
  assert(Buffer.byteLength(JSON.stringify({ event, data })) <= 10 * 1024)
  assert.equal(data.totalReactionTypes, 300)
  assert(data.reactions.length > 100 && data.reactions.length < 300)
  assert.deepEqual(data.reactions[0], { reaction: { type: 'customEmoji', customEmojiId: '-9223372036854775808' }, count: 11 })
})

test('malformed native emoji text cannot cause an out-of-contract publication', async () => {
  const { handleUpdate, events } = await setup()
  await handleUpdate({ ...actorReaction, newReactions: [{ _: 'reactionEmoji', emoticon: '🌟'.repeat(33) }] })
  assert.deepEqual(events[0][1].newReactions, [])
})
