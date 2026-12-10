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

