import assert from 'node:assert/strict'
import test from 'node:test'
import { createChatMethods } from '../src/chats.mjs'
import { createTelegramClient } from '../src/telegram.mjs'

test('chat names come from the requested peer and topic names come from its forum', async () => {
  const calls = []
  const api = {
    async getPeer(chatId) {
      calls.push(['peer', chatId])
      return { id: chatId, displayName: 'Private chat' }
    },
    async getForumTopicsById(chatId, topicId) {
      calls.push(['topic', chatId, topicId])
      return [topicId === 7 ? { id: 7, title: 'Release notes' } : null]
    }
  }
  const methods = createChatMethods(api)
  assert.deepEqual(await methods.getChat({ chatId: '42' }), { ok: true, chatId: '42', title: 'Private chat' })
  assert.deepEqual(await methods.getTopic({ chatId: '42', topicId: 7 }),
    { ok: true, chatId: '42', topicId: 7, title: 'Release notes' })
  assert.deepEqual(await methods.getTopic({ chatId: '42', topicId: 8 }), { ok: false, code: 'topic_unavailable' })
  assert.deepEqual(await methods.getTopic({ chatId: '042', topicId: 7 }), { ok: false, code: 'invalid_input' })
  assert.deepEqual(calls, [['peer', 42], ['topic', 42, 7], ['topic', 42, 8]])
})

test('typing refuses an unconfirmed topic and forwards a verified topic with each action', async () => {
  const calls = []
  const methods = createChatMethods({
    async getForumTopicsById(chatId, id) { return [chatId === 42 && id === 7 ? { id: 7 } : null] },
    async sendTyping(...args) { calls.push(args) }
  })
  assert.deepEqual(await methods.setChatAction({ chatId: '42', topicId: 8, action: 'typing' }),
    { ok: false, code: 'topic_unavailable' })
  assert.deepEqual(await methods.setChatAction({ chatId: '43', topicId: 7, action: 'typing' }),
    { ok: false, code: 'topic_unavailable' })
  assert.deepEqual(await methods.setChatAction({ chatId: '42', topicId: 7, action: 'upload_photo' }),
    { ok: false, code: 'invalid_input' })
  assert.deepEqual(await methods.setChatAction({ chatId: '42', topicId: 7, action: 'typing' }), { ok: true })
  assert.deepEqual(await methods.setChatAction({ chatId: '42', topicId: 7, action: 'cancel' }), { ok: true })
  assert.deepEqual(await methods.setChatAction({ chatId: '42', action: 'typing' }), { ok: true })
  assert.deepEqual(calls, [[42, 'typing', { threadId: 7 }], [42, 'cancel', { threadId: 7 }], [42, 'typing']])
})

test('mtcute encodes typing and cancellation with the confirmed private topic in topMsgId', async () => {
  const client = createTelegramClient({ apiId: 123, usePfs: true })
  const base = client._client
  const calls = []
  const peer = { _: 'inputPeerUser', userId: 42, accessHash: 1n }
  try {
    await client.prepare()
    base.storage.peers.getById = async () => peer
    base.call = async request => {
      calls.push(request)
      if (request._ === 'messages.getForumTopicsByID') {
        return { _: 'messages.forumTopics', topics: [{ _: 'forumTopic', id: 7, title: 'Thread' }], messages: [], chats: [], users: [] }
      }
      assert.equal(request._, 'messages.setTyping')
      return true
    }
    const methods = createChatMethods(client)
    for (const action of ['typing', 'cancel']) {
      assert.deepEqual(await methods.setChatAction({ chatId: '42', topicId: 7, action }), { ok: true })
    }
    assert.deepEqual(calls.filter(call => call._ === 'messages.setTyping'), [
      { _: 'messages.setTyping', peer, action: { _: 'sendMessageTypingAction' }, topMsgId: 7 },
      { _: 'messages.setTyping', peer, action: { _: 'sendMessageCancelAction' }, topMsgId: 7 }
    ])
  } finally { await client.destroy() }
})
