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
  const dispatched = []
  return {
    calls,
    dispatched,
    async resolvePeer(chat) { return inputPeer(chat) },
    async call(request) {
      calls.push(request)
      return answer(request, calls.length)
    },
    handleClientUpdate(...args) { dispatched.push(args) }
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

const live = (id, extra = {}) => topics({ _: 'forumTopic', id, title: 'T', iconColor: 7322096, ...extra })

test('private edit succeeds when Telegram answers without a service message', async () => {
  const { client, events, methods } = setup(request => request._ === 'messages.getForumTopicsByID' ? live(586299)
    : { _: 'updates', updates: [{ _: 'updateEditForumTopic', peer: { _: 'peerUser', userId: 8768223629 },
      topicId: 586299, title: 'R' }], users: [], chats: [], date, seq: 0 })
  assert.deepEqual(await methods.editTopic({ chatId: String(user), topicId: 586299, title: 'R', iconEmojiId: null }), { ok: true })
  const edit = client.calls.find(call => call._ === 'messages.editForumTopic')
  assert.equal(edit.title, 'R')
  assert.ok(Long.ZERO.equals(edit.iconEmojiId))
  assert.equal(events.length, 1)
  assert.deepEqual({ ...events[0][1], occurredAt: undefined },
    { chatId: String(user), topicId: 586299, action: 'edited', title: 'R', occurredAt: undefined })
})

test('closing is forbidden in private chats and idempotent in groups', async () => {
  const { client, events, methods } = setup((request, count) => {
    if (request._ === 'messages.getForumTopicsByID') return live(73)
    if (count === 4) throw Object.assign(Error('x'), { text: 'TOPIC_NOT_MODIFIED' })
    return { _: 'updates', updates: [], users: [], chats: [], date, seq: 0 }
  })
  assert.deepEqual(await methods.closeTopic({ chatId: String(user), topicId: 5 }), { ok: false, code: 'telegram_forbidden' })
  assert.equal(client.calls.length, 0)
  assert.deepEqual(await methods.closeTopic({ chatId: String(group), topicId: 73 }), { ok: true })
  assert.deepEqual(await methods.reopenTopic({ chatId: String(group), topicId: 73 }), { ok: true })
  assert.deepEqual(client.calls.filter(call => call._ === 'messages.editForumTopic').map(call => call.closed), [true, false])
  assert.deepEqual(events.map(([, data]) => [data.action, data.closed]), [['closed', true]])
})

test('General cannot be renamed or deleted and an empty edit is rejected', async () => {
  const { client, methods } = setup(() => live(1))
  assert.deepEqual(await methods.editTopic({ chatId: String(group), topicId: 1, title: 'G' }), { ok: false, code: 'invalid_input' })
  assert.deepEqual(await methods.deleteTopic({ chatId: String(group), topicId: 1 }), { ok: false, code: 'invalid_input' })
  assert.deepEqual(await methods.editTopic({ chatId: String(group), topicId: 5 }), { ok: false, code: 'invalid_input' })
  assert.equal(client.calls.length, 0)
})

test('changes to a deleted topic report topic_deleted', async () => {
  const { client, methods } = setup(() => topics({ _: 'forumTopicDeleted', id: 9 }))
  assert.deepEqual(await methods.deleteTopic({ chatId: String(group), topicId: 9 }), { ok: false, code: 'topic_deleted' })
  assert.deepEqual(await methods.editTopic({ chatId: String(group), topicId: 9, title: 'X' }), { ok: false, code: 'topic_deleted' })
  assert.equal(client.calls.length, 2)
})

test('deletion repeats until Telegram reports no remaining history', async () => {
  const offsets = [5, 0]
  const { client, events, methods } = setup(request => request._ === 'messages.getForumTopicsByID' ? live(73)
    : { _: 'messages.affectedHistory', pts: 1, ptsCount: 1, offset: offsets.shift() })
  assert.deepEqual(await methods.deleteTopic({ chatId: String(group), topicId: 73 }), { ok: true })
  assert.deepEqual(client.calls.filter(call => call._ === 'messages.deleteTopicHistory').map(call => call.topMsgId), [73, 73])
  assert.deepEqual(events, [])
})

function service(action, extra = {}) {
  return { raw: { _: 'messageService', id: 74, out: false, date, peerId: { _: 'peerChannel', channelId },
    fromId: { _: 'peerUser', userId: user }, replyTo: { _: 'messageReplyHeader', forumTopic: true, replyToMsgId: 73 },
    action, ...extra } }
}

test('group service messages become topic changes', async () => {
  const { events, methods } = setup(() => assert.fail('No Telegram call expected'))
  const base = { chatId: String(group), topicId: 73, userId: String(user), occurredAt }
  await methods.handleMessage(service({ _: 'messageActionTopicEdit', closed: true }))
  await methods.handleMessage(service({ _: 'messageActionTopicEdit', closed: false }, { id: 75 }))
  await methods.handleMessage(service({ _: 'messageActionTopicEdit', title: 'X' }, { id: 76 }))
  await methods.handleMessage(service({ _: 'messageActionTopicEdit', title: 'Y', closed: true }, { id: 77 }))
  await methods.handleMessage(service({ _: 'messageActionTopicEdit', hidden: true }, { id: 78 }))
  await methods.handleMessage({ raw: { _: 'messageService', id: 1418, out: false, date, peerId: { _: 'peerUser', userId: user },
    replyTo: { _: 'messageReplyHeader', forumTopic: true, replyToTopId: 586310 },
    action: { _: 'messageActionTopicCreate', titleMissing: true, title: 'probe: user-...' } } })
  await methods.handleMessage({ raw: { _: 'message', id: 79, date, peerId: { _: 'peerChannel', channelId }, message: 'hi' } })
  assert.deepEqual(events.map(([name, data]) => [name, data]), [
    ['telegram.topic.changed', { ...base, action: 'closed', closed: true }],
    ['telegram.topic.changed', { ...base, action: 'reopened', closed: false }],
    ['telegram.topic.changed', { ...base, action: 'edited', title: 'X' }],
    ['telegram.topic.changed', { ...base, action: 'closed', title: 'Y', closed: true }],
    ['telegram.topic.changed', { chatId: String(user), topicId: 586310, action: 'created', title: 'probe: user-...',
      userId: String(user), occurredAt }]
  ])
})

test('the same service message is published once', async () => {
  const { events, methods } = setup(() => created({ _: 'peerChannel', channelId }, 73))
  await methods.createTopic({ chatId: String(group), title: 'S' }, context)
  await methods.handleMessage({ raw: created({ _: 'peerChannel', channelId }, 73).updates[1].message })
  await methods.handleMessage(service({ _: 'messageActionTopicEdit', closed: true }))
  await methods.handleMessage(service({ _: 'messageActionTopicEdit', closed: true }))
  assert.deepEqual(events.map(([, data]) => data.action), ['created', 'closed'])
})

test('a failed update publication can be replayed', async () => {
  let failures = 1
  const events = []
  const methods = createTopicMethods(fakeClient(() => assert.fail()), { botId: '1', emit: (...event) => {
    if (failures-- > 0) throw Error('controller unavailable')
    events.push(event)
  } })
  await assert.rejects(methods.handleMessage(service({ _: 'messageActionTopicEdit', closed: true })))
  await methods.handleMessage(service({ _: 'messageActionTopicEdit', closed: true }))
  assert.equal(events.length, 1)
})

test('an edit of General without a reply header refers to topic 1', async () => {
  const { events, methods } = setup(() => assert.fail())
  await methods.handleMessage(service({ _: 'messageActionTopicEdit', closed: true }, { replyTo: undefined }))
  assert.deepEqual(events.map(([, data]) => [data.topicId, data.action]), [[1, 'closed']])
})

test('topic methods dispatch Telegram answers so service messages publish at once', async () => {
  const answer = created({ _: 'peerChannel', channelId }, 73)
  const { client, methods } = setup(request => request._ === 'messages.getForumTopicsByID' ? live(73) : answer)
  await methods.createTopic({ chatId: String(group), title: 'S' }, context)
  await methods.editTopic({ chatId: String(group), topicId: 73, title: 'R' })
  await methods.closeTopic({ chatId: String(group), topicId: 73 })
  assert.deepEqual(client.dispatched, [[answer, false], [answer, false], [answer, false]])
})

test('topic deletion asks for the channel difference at once', async () => {
  const offsets = [5, 0]
  const { client, methods } = setup(request => request._ === 'messages.getForumTopicsByID' ? live(73)
    : { _: 'messages.affectedHistory', pts: 40 + offsets.length, ptsCount: 1, offset: offsets.shift() })
  assert.deepEqual(await methods.deleteTopic({ chatId: String(group), topicId: 73 }), { ok: true })
  assert.equal(client.dispatched.length, 1)
  const [[updates, noDispatch]] = client.dispatched
  assert.equal(noDispatch, false)
  assert.deepEqual(updates.updates, [{ _: 'updateChannelTooLong', channelId, pts: 41 }])
})

test('private topic deletion asks for the common difference, also after a partial failure', async () => {
  let count = 0
  const { client, methods } = setup(request => {
    if (request._ === 'messages.getForumTopicsByID') return live(586299)
    if (++count === 2) throw Object.assign(Error('x'), { text: 'FLOOD_WAIT_3' })
    return { _: 'messages.affectedHistory', pts: 9, ptsCount: 1, offset: 5 }
  })
  assert.deepEqual(await methods.deleteTopic({ chatId: String(user), topicId: 586299 }), { ok: false, code: 'outcome_unknown' })
  assert.deepEqual(client.dispatched, [[{ _: 'updatesTooLong' }, false]])
})

test('a deletion refused before any history is removed asks for nothing', async () => {
  const { client, methods } = setup(request => {
    if (request._ === 'messages.getForumTopicsByID') return live(73)
    throw Object.assign(Error('x'), { text: 'CHAT_ADMIN_REQUIRED' })
  })
  assert.deepEqual(await methods.deleteTopic({ chatId: String(group), topicId: 73 }), { ok: false, code: 'telegram_forbidden' })
  assert.deepEqual(client.dispatched, [])
})
