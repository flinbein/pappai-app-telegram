import assert from 'node:assert/strict'
import test from 'node:test'
import { BotChatJoinRequestUpdate, PeersIndex } from '@mtcute/node'
import Long from 'long'
import { createJoinRequestMethods } from '../src/join-requests.mjs'

const date = 1760000000
const chat = { _: 'channel', id: 51, title: 'Test', megagroup: true }
const query = Long.fromString('9007199254740993')
const unavailable = { ok: false, code: 'request_unavailable' }

function setup(call = async () => true) {
  const events = []
  const calls = []
  const cachedPeers = new Map()
  let time = date * 1000
  let publishError
  const methods = createJoinRequestMethods({
    storage: { peers: { getCompleteById: id => cachedPeers.get(id) } },
    async call(request, options) {
      calls.push(request)
      assert.ok(options.abortSignal instanceof AbortSignal)
      return call()
    }
  }, async (...event) => {
    if (publishError) throw publishError
    events.push(event)
  }, () => time)
  return {
    ...methods, events, calls, cachedPeers,
    setTime: value => { time = value },
    setPublishError: error => { publishError = error },
    async request(raw = {}, peer = chat) {
      await methods.handleUpdate(new BotChatJoinRequestUpdate({
        _: 'updateBotChatInviteRequester', peer: { _: 'peerChannel', channelId: 51 },
        date, qts: 1, userId: 42, about: 'private bio', invite: { link: 'secret' }, ...raw
      }, PeersIndex.from({ chats: peer ? [peer] : [] })))
      return events.at(-1)?.[1]
    },
    answer(event, action = 'approve', change = {}) {
      const { chatId, userId, requestId } = event
      return methods.answerJoinRequest({ chatId, userId, requestId, action, ...change })
    }
  }
}

test('ordinary requests publish only a chat-wide notification and use acknowledged delivery', async () => {
  const app = setup()
  const event = await app.request()
  assert.deepEqual(app.events, [['telegram.joinRequest.received', {
    chatId: '-1000000000051', chatType: 'supergroup', userId: '42',
    requestedAt: new Date(date * 1000).toISOString()
  }, true]])
  assert.deepEqual(await app.answer(event), { ok: false, code: 'invalid_input' })
  assert.deepEqual(app.calls, [])
})

test('answer is scoped to the chat, applicant and latest native query', async () => {
  const app = setup()
  const first = await app.request({ queryId: query })
  const secondQuery = query.add(1)
  const second = await app.request({ qts: 2, queryId: secondQuery })
  await app.request({ queryId: query })
  await app.request({ qts: 2, queryId: secondQuery })
  assert.equal(app.events.length, 2)
  assert.notEqual(first.requestId, second.requestId)
  assert.equal(second.expiresAt, new Date(date * 1000 + 10_000).toISOString())
  assert.equal('queryId' in second, false)
  assert.deepEqual(await app.answer(first), unavailable)
  assert.deepEqual(await app.answer(second, 'decline', { userId: '43' }), unavailable)
  assert.deepEqual(await app.answer(second, 'decline', { chatId: '-52' }), unavailable)
  assert.deepEqual(await app.answer(second, 'decline'), { ok: true })
  assert.deepEqual(await app.answer(second), unavailable)
  assert.deepEqual(app.calls, [{
    _: 'bots.setJoinChatResults', queryId: secondQuery, result: { _: 'joinChatBotResultDeclined' }
  }])
})

test('one attempted answer can target only its own query, even while the next request arrives', async () => {
  const pending = Promise.withResolvers()
  const app = setup(() => pending.promise)
  const first = await app.request({ queryId: query })
  const answer = app.answer(first)
  assert.deepEqual(await app.answer(first), unavailable)
  const next = await app.request({ qts: 2, queryId: query.add(1) })
  pending.resolve(true)
  assert.deepEqual(await answer, { ok: true })
  assert.deepEqual(app.calls, [{
    _: 'bots.setJoinChatResults', queryId: query, result: { _: 'joinChatBotResultApproved' }
  }])
  assert.notEqual(first.requestId, next.requestId)
})

test('a distinct out-of-order request is delivered without replacing the live query', async () => {
  const app = setup()
  const liveQuery = query.add(1)
  const live = await app.request({ qts: 2, queryId: liveQuery })
  const older = await app.request({ queryId: query })
  assert.equal(app.events.length, 2)
  assert.equal('requestId' in older, false)
  await app.request({ queryId: query })
  assert.equal(app.events.length, 2)
  assert.deepEqual(await app.answer(live), { ok: true })
  assert.deepEqual(app.calls.map(call => call.queryId), [liveQuery])
})

test('expired queries are notification-only on recovery and actionable IDs expire locally', async () => {
  const app = setup()
  const event = await app.request({ queryId: query })
  app.setTime(date * 1000 + 10_000)
  assert.deepEqual(await app.answer(event), unavailable)
  const recovered = await app.request({ qts: 2, queryId: query.add(1) })
  assert.equal('requestId' in recovered, false)
  assert.equal('expiresAt' in recovered, false)
  assert.deepEqual(app.calls, [])
})

test('a failed publication leaves the same update eligible for recovery', async () => {
  const app = setup()
  app.setPublishError(new Error('Controller disconnected'))
  await assert.rejects(app.request({ queryId: query }), /Controller disconnected/)
  app.setPublishError()
  assert.ok((await app.request({ queryId: query })).requestId)
})

test('broadcast channels, inconsistent peer metadata and non-user subjects are ignored', async () => {
  const app = setup()
  await app.request({}, { ...chat, megagroup: false, broadcast: true })
  await app.request({}, { ...chat, id: 52 })
  await app.request({ userId: 0 })
  assert.deepEqual(app.events, [])
  assert.equal((await app.request({ peer: { _: 'peerChat', chatId: 52 } })).chatType, 'group')
})

test('a supergroup request without bundled peers uses confirmed cached metadata', async () => {
  const app = setup()
  await app.request({}, null)
  assert.deepEqual(app.events, [])
  app.cachedPeers.set(-1000000000051, chat)
  assert.equal((await app.request({}, null)).chatId, '-1000000000051')
  await app.request({ qts: 2 }, { ...chat, megagroup: false, broadcast: true })
  assert.equal(app.events.length, 1)
})
