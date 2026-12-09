import assert from 'node:assert/strict'
import test from 'node:test'
import { createMessageMethods } from '../src/messages.mjs'
import { createPinMethods } from '../src/pins.mjs'
import { createTelegramClient } from '../src/telegram.mjs'

const chatId = '-1000000000042'
const channel = { _: 'peerChannel', channelId: 42 }
const inputChannel = { _: 'inputPeerChannel', channelId: 42 }
const inTopic = (id, topic) => ({
  raw: { _: 'message', id, peerId: channel,
    ...(topic && { replyTo: { _: 'messageReplyHeader', forumTopic: true, replyToTopId: topic } }) },
  chat: { isForum: true }
})

function setup({ messages = [], overrides = {}, emit } = {}) {
  const calls = []
  const dispatched = []
  const emitted = []
  const updates = { _: 'updates', updates: [], users: [], chats: [], seq: 0, date: 1 }
  const client = {
    async getMessages(_peer, ids) { return messages.filter(message => ids.includes(message.raw.id)) },
    async resolvePeer(chat) { return chat > 0 ? { _: 'inputPeerUser', userId: chat } : inputChannel },
    async getPeer(chat) {
      return { id: chat, raw: { _: chat > 0 ? 'user' : 'channel' }, isForum: chat < 0 }
    },
    async getForumTopicsById(_chat, id) { return [{ id, raw: { peer: channel } }] },
    async call(request) { calls.push(request); return updates },
    handleClientUpdate(...args) { dispatched.push(args) },
    ...overrides
  }
  const methods = createPinMethods(client, {
    ...createMessageMethods(client, () => {}),
    emit: emit ?? ((...args) => { emitted.push(args) })
  })
  return { methods, calls, updates, dispatched, emitted }
}

test('pin and unpin mutate a verified message and route the RPC response through native updates', async () => {
  const { methods, calls, updates, dispatched, emitted } = setup({ messages: [inTopic(90, 8)] })
  const address = { chatId, topicId: 8, messageId: 90 }
  assert.deepEqual(await methods.pin(address), { ok: true })
  assert.deepEqual(await methods.pin({ ...address, notify: true }), { ok: true })
  assert.deepEqual(await methods.unpin(address), { ok: true })
  assert.deepEqual(calls, [
    { _: 'messages.updatePinnedMessage', peer: inputChannel, id: 90, silent: true },
    { _: 'messages.updatePinnedMessage', peer: inputChannel, id: 90, silent: false },
    { _: 'messages.updatePinnedMessage', peer: inputChannel, id: 90, unpin: true }
  ])
  assert.deepEqual(dispatched, [[updates, false], [updates, false], [updates, false]])
  assert.deepEqual(emitted, [])
})

test('pin and unpin reject a message in a different topic or chat', async () => {
  const { methods, calls } = setup({ messages: [inTopic(90, 8)] })
  assert.deepEqual(await methods.pin({ chatId, topicId: 1, messageId: 90 }), { ok: false, code: 'message_unavailable' })
  assert.deepEqual(await methods.unpin({ chatId: '44', messageId: 90 }), { ok: false, code: 'message_unavailable' })
  assert.deepEqual(await methods.pin({ chatId, messageId: 90, notify: 'true' }), { ok: false, code: 'invalid_input' })
  assert.deepEqual(calls, [])
})

test('unpinAll sends every batch to the verified General topic', async () => {
  const calls = []
  const { methods, emitted } = setup({ overrides: {
    async call(request) {
      calls.push(request)
      return { _: 'messages.affectedHistory', pts: calls.length, ptsCount: 1, offset: calls.length === 1 ? 1 : 0 }
    }
  } })
  assert.deepEqual(await methods.unpinAll({ chatId, topicId: 1 }), { ok: true })
  assert.deepEqual(calls, [
    { _: 'messages.unpinAllMessages', peer: inputChannel, topMsgId: 1 },
    { _: 'messages.unpinAllMessages', peer: inputChannel, topMsgId: 1 }
  ])
  assert.deepEqual(emitted, [])
})

test('unpinAll reports an unknown outcome when a later batch fails', async () => {
  let requests = 0
  const { methods } = setup({ overrides: {
    async call() {
      if (++requests > 1) throw { text: 'CHAT_ADMIN_REQUIRED' }
      return { _: 'messages.affectedHistory', pts: 1, ptsCount: 1, offset: 1 }
    }
  } })
  assert.deepEqual(await methods.unpinAll({ chatId, topicId: 1 }), { ok: false, code: 'outcome_unknown' })
  assert.equal(requests, 2)
})

test('unpinAll requires exact topic membership and rejects an unaddressable scoped peer', async () => {
  const wrongPeer = setup({ overrides: {
    async getForumTopicsById() { return [{ id: 8, raw: { peer: { _: 'peerChannel', channelId: 43 } } }] }
  } })
  assert.deepEqual(await wrongPeer.methods.unpinAll({ chatId, topicId: 8 }), { ok: false, code: 'topic_unavailable' })
  assert.deepEqual(wrongPeer.calls, [])
  const monoforum = setup({ overrides: {
    async getPeer(chat) { return { id: chat, raw: { _: 'channel', monoforum: true } } }
  } })
  assert.deepEqual(await monoforum.methods.unpinAll({ chatId, topicId: 8 }), { ok: false, code: 'unsupported_scope' })
  assert.deepEqual(monoforum.calls, [])
})

test('unpinAll supports an exact private topic and preserves an explicitly chat-wide scope', async () => {
  const calls = []
  const { methods } = setup({ overrides: {
    async getForumTopicsById(peer, id) { return [{ id, raw: { peer: { _: 'peerUser', userId: peer.userId } } }] },
    async call(request) {
      calls.push(request)
      return { _: 'messages.affectedHistory', pts: 1, ptsCount: 0, offset: 0 }
    }
  } })
  assert.deepEqual(await methods.unpinAll({ chatId: '55', topicId: 8 }), { ok: true })
  assert.deepEqual(await methods.unpinAll({ chatId }), { ok: true })
  assert.deepEqual(calls, [
    { _: 'messages.unpinAllMessages', peer: { _: 'inputPeerUser', userId: 55 }, topMsgId: 8 },
    { _: 'messages.unpinAllMessages', peer: inputChannel }
  ])
})

test('pin changes omit unconfirmed topics and ignore duplicated IDs and pin service messages', async () => {
  const { methods, emitted } = setup({ messages: [inTopic(90, 8), inTopic(91)] })
  await methods.handleUpdate({ _: 'updateNewChannelMessage', message: { action: { _: 'messageActionPinMessage' } } })
  await methods.handleUpdate({ _: 'updatePinnedChannelMessages', channelId: 42, messages: [90, 91, 92, 0, 90], pinned: false })
  assert.deepEqual(emitted, [
    ['telegram.message.pinChanged', { chatId, topicId: 8, messageId: 90, pinned: false }, true],
    ['telegram.message.pinChanged', { chatId, topicId: 1, messageId: 91, pinned: false }, true],
    ['telegram.message.pinChanged', { chatId, messageId: 92, pinned: false }, true]
  ])
})

test('pin changes wait for each acknowledgement and propagate a failed publish', async () => {
  const receipt = Promise.withResolvers()
  const emitted = []
  const received = Promise.withResolvers()
  const { methods } = setup({ emit: (...args) => { emitted.push(args); received.resolve(); return receipt.promise } })
  const completion = methods.handleUpdate({
    _: 'updatePinnedMessages', peer: { _: 'peerChat', chatId: 9 }, messages: [11, 12], pinned: true
  })
  await received.promise
  assert.deepEqual(emitted, [['telegram.message.pinChanged', { chatId: '-9', messageId: 11, pinned: true }, true]])
  receipt.reject(Error('publish failed'))
  await assert.rejects(completion, /publish failed/)
})

test('mtcute dispatches the native pin vector returned by the bot RPC', { timeout: 5000 }, async () => {
  const client = createTelegramClient({ apiId: 123, usePfs: false, disableUpdates: false })
  const base = client._client
  const event = Promise.withResolvers()
  const methods = createPinMethods(client, {
    ...createMessageMethods(client, () => {}), emit: (...args) => event.resolve(args)
  })
  const message = { _: 'message', id: 11, peerId: { _: 'peerChat', chatId: 9 }, message: 'Test', date: 1 }
  base.call = async request => {
    if (request._ === 'updates.getState') return { _: 'updates.state', pts: 10, qts: 1, date: 1, seq: 1 }
    if (request._ === 'updates.getDifference') return { _: 'updates.differenceEmpty', date: 1, seq: 1 }
    if (request._ === 'messages.getMessages') return { _: 'messages.messages', messages: [message], users: [], chats: [] }
    assert.deepEqual(request, { _: 'messages.updatePinnedMessage', peer: { _: 'inputPeerChat', chatId: 9 },
      id: 11, silent: true })
    return { _: 'updateShort', date: 1, update: {
      _: 'updatePinnedMessages', peer: message.peerId, messages: [11], pinned: true, pts: 11, ptsCount: 1
    } }
  }
  try {
    await client.prepare()
    await client.startUpdatesLoop()
    client.onRawUpdate.add(({ update }) => { void methods.handleUpdate(update).catch(event.reject) })
    assert.deepEqual(await methods.pin({ chatId: '-9', messageId: 11 }), { ok: true })
    assert.deepEqual(await event.promise, ['telegram.message.pinChanged', { chatId: '-9', messageId: 11, pinned: true }, true])
  } finally {
    await client.destroy()
  }
})
