import assert from 'node:assert/strict'
import test from 'node:test'
import Long from 'long'
import { createTopicMethods } from '../src/topics.mjs'

const user = 114772672
const channelId = 4392927400
const group = -1004392927400

function inputPeer(chat) {
  if (chat > 0) return { _: 'inputPeerUser', userId: chat, accessHash: Long.ZERO }
  return { _: 'inputPeerChannel', channelId: Number(String(chat).slice(4)), accessHash: Long.ZERO }
}

function fakeClient(answer) {
  const calls = []
  return {
    calls,
    async resolvePeer(chat) { return inputPeer(chat) },
    async call(request) {
      calls.push(request)
      return answer(request, calls.length)
    },
    handleClientUpdate() {}
  }
}

function topics(...items) {
  return { _: 'messages.forumTopics', count: items.length, topics: items, messages: [], chats: [], users: [] }
}

function setup(answer) {
  const events = []
  const client = fakeClient(answer)
  const methods = createTopicMethods(client, { botId: '8768223629', emit: (...event) => { events.push(event) } })
  return { client, events, methods }
}

test('topic.get reports closed state, icon and deletion', async () => {
  const { client, methods } = setup(request => {
    assert.equal(request._, 'messages.getForumTopicsByID')
    const [id] = request.topics
    if (id === 7) return topics({ _: 'forumTopic', id: 7, title: 'Notes', closed: true, iconColor: 7322096,
      iconEmojiId: Long.fromNumber(5) })
    if (id === 8) return topics({ _: 'forumTopicDeleted', id: 8 })
    if (id === 9) return topics({ _: 'forumTopic', id: 9, title: 'Open', iconColor: 7322096 })
    return topics()
  })
  assert.deepEqual(await methods.getTopic({ chatId: '42', topicId: 7 }),
    { ok: true, chatId: '42', topicId: 7, title: 'Notes', closed: true, iconColor: 7322096, iconEmojiId: '5' })
  assert.deepEqual(await methods.getTopic({ chatId: '42', topicId: 9 }),
    { ok: true, chatId: '42', topicId: 9, title: 'Open', closed: false, iconColor: 7322096 })
  assert.deepEqual(await methods.getTopic({ chatId: '42', topicId: 8 }), { ok: false, code: 'topic_deleted' })
  assert.deepEqual(await methods.getTopic({ chatId: '42', topicId: 10 }), { ok: false, code: 'topic_unavailable' })
  assert.deepEqual(await methods.getTopic({ chatId: '042', topicId: 7 }), { ok: false, code: 'invalid_input' })
  assert.equal(client.calls.length, 4)
})

test('topic.get maps a missing forum to topic_unavailable', async () => {
  const { methods } = setup(() => { throw Object.assign(Error('x'), { text: 'CHANNEL_FORUM_MISSING' }) })
  assert.deepEqual(await methods.getTopic({ chatId: String(group), topicId: 3 }), { ok: false, code: 'topic_unavailable' })
})


const date = 1796907665
const occurredAt = new Date(date * 1000).toISOString()
const context = { appId: 'app', callerId: 'caller', callId: 'call-1' }

function created(peerId, id, replyTo, title = 'S') {
  return { _: 'updates', updates: [
    { _: 'updateMessageID', id, randomId: Long.ONE },
    { _: peerId._ === 'peerChannel' ? 'updateNewChannelMessage' : 'updateNewMessage', message: {
      _: 'messageService', id, out: true, peerId, date, ...(replyTo && { replyTo }),
      fromId: { _: 'peerUser', userId: 8768223629 }, action: { _: 'messageActionTopicCreate', title, iconColor: 7322096 }
    } }
  ], users: [], chats: [], date, seq: 0 }
}

test('creating a private topic returns the topic ID from the reply header', async () => {
  const { client, events, methods } = setup(() => created({ _: 'peerUser', userId: user }, 1414,
    { _: 'messageReplyHeader', forumTopic: true, replyToTopId: 586293 }))
  assert.deepEqual(await methods.createTopic({ chatId: String(user), title: 'S' }, context),
    { ok: true, chatId: String(user), topicId: 586293, messageId: 1414, title: 'S' })
  assert.equal(client.calls[0]._, 'messages.createForumTopic')
  assert.equal(client.calls[0].title, 'S')
  assert.deepEqual(events, [['telegram.topic.changed',
    { chatId: String(user), topicId: 586293, action: 'created', title: 'S', occurredAt }, true]])
})

test('creating a group topic uses the service message ID', async () => {
  const { methods } = setup(() => created({ _: 'peerChannel', channelId }, 73))
  assert.deepEqual(await methods.createTopic({ chatId: String(group), title: 'S', iconColor: 0xFFD67E }, context),
    { ok: true, chatId: String(group), topicId: 73, messageId: 73, title: 'S' })
})

test('topic creation validates input and derives the retry ID from the key', async () => {
  const { client, methods } = setup(() => created({ _: 'peerChannel', channelId }, 73))
  for (const input of [{ title: '' }, { title: 'x'.repeat(129) }, { title: 'S', iconColor: 1 },
    { title: 'S', iconEmojiId: 'abc' }, { title: 'S', idempotencyKey: 'k', retryOfCallId: 'c' }]) {
    assert.deepEqual(await methods.createTopic({ chatId: String(group), ...input }, context), { ok: false, code: 'invalid_input' })
  }
  assert.equal(client.calls.length, 0)
  await methods.createTopic({ chatId: String(group), title: 'S', iconEmojiId: '5', idempotencyKey: 'k' }, context)
  await methods.createTopic({ chatId: String(group), title: 'S', iconEmojiId: '5', idempotencyKey: 'k' }, { ...context, callId: 'call-2' })
  assert.equal(client.calls[0].randomId.toString(), client.calls[1].randomId.toString())
  assert.equal(client.calls[0].iconEmojiId.toString(), '5')
})

test('topic creation maps missing rights and an unconfirmed result', async () => {
  const forbidden = setup(() => { throw Object.assign(Error('x'), { text: 'CHAT_ADMIN_REQUIRED' }) })
  assert.deepEqual(await forbidden.methods.createTopic({ chatId: String(group), title: 'S' }, context),
    { ok: false, code: 'telegram_forbidden' })
  const unknown = setup(() => ({ _: 'updates', updates: [], users: [], chats: [], date, seq: 0 }))
  assert.deepEqual(await unknown.methods.createTopic({ chatId: String(group), title: 'S' }, context),
    { ok: false, code: 'outcome_unknown' })
})
