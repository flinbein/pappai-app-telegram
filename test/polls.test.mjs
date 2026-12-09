import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import Long from 'long'
import { createPollAddressStore, createPollMethods } from '../src/polls.mjs'

const address = { chatId: '-1001234567890', topicId: 42, messageId: 7 }
const peer = { _: 'peerChannel', channelId: 1234567890 }
const pollId = Long.fromString('9007199254740995')
const choice = Uint8Array.of(0)
const poll = { _: 'poll', id: pollId, question: { text: 'Which?' }, answers: [
  { text: { text: 'A' }, option: choice }, { text: { text: 'B' }, option: Uint8Array.of(1) }
] }
const found = { raw: { _: 'message', id: 7, peerId: peer, out: true,
  replyTo: { _: 'messageReplyHeader', forumTopic: true, replyToTopId: 42 },
  media: { _: 'messageMediaPoll', poll } } }
const sent = { ok: true, message: address }

test('send verifies destination, mirrors topic routing and derives a stable send ID', async () => {
  const calls = []
  const remembered = new Map()
  const methods = createPollMethods({ async sendMedia(...args) { calls.push(args); return found } }, {
    prepareSend: async () => ({ ok: true, chat: Number(address.chatId), topicId: 42, options: { replyTo: 9, threadId: 42 } }),
    randomId: (...args) => { assert.equal(args[0], 'sendPoll'); return Long.ONE },
    completeSend: async (_, message, topic, confirm) => { assert.equal(topic, 42); confirm(message); return sent },
    publish(message) {
      assert.equal(message, found)
      assert.deepEqual(remembered.get(String(pollId)), address)
    },
    addresses: { remember: async (id, value) => remembered.set(id, value) }
  })
  const input = { ...address, question: 'Which?', options: ['A', 'B'] }
  assert.equal((await methods.sendPoll({ ...input, options: ['A', 'A'] })).code, 'invalid_input')
  const result = await methods.sendPoll(input)
  assert.deepEqual(result, { ok: true, ...address, poll: { id: String(pollId), question: 'Which?',
    options: [{ id: 'AA', text: 'A' }, { id: 'AQ', text: 'B' }], closed: false, anonymous: true } })
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0][1], { type: 'poll', question: 'Which?', answers: ['A', 'B'], public: false })
  assert.deepEqual([calls[0][2].replyTo, calls[0][2].threadId, calls[0][2].randomId], [9, 42, Long.ONE])
  assert.deepEqual(remembered.get(String(pollId)), address)
})

test('close rejects another topic and non-polls, confirms a matching native close', async () => {
  const requests = []
  const updates = []
  const methods = createPollMethods({
    resolvePeer: async () => ({ _: 'inputPeerChannel', channelId: 1234567890, accessHash: Long.ONE }),
    async call(request) {
      requests.push(request)
      return { updates: [{ _: 'updateMessagePoll', pollId, poll: { ...poll, closed: true } }] }
    },
    handleClientUpdate(response) { updates.push(response) }
  }, {
    prepareEdit: async input => input.topicId === 42
      ? { ok: true, chat: Number(address.chatId), found: input.messageId === 7 ? found : { raw: { ...found.raw, id: input.messageId,
        media: { ...found.raw.media, poll: { ...poll, multipleChoice: true } } } }, topicId: 42 }
      : { ok: false, code: 'message_unavailable' },
    addresses: { remember: async () => {} }
  })
  assert.equal((await methods.closePoll({ ...address, topicId: 43 })).code, 'message_unavailable')
  assert.equal((await methods.closePoll({ ...address, messageId: 8 })).code, 'message_unavailable')
  assert.deepEqual(await methods.closePoll(address), { ok: true })
  assert.equal(requests.length, 1)
  assert.equal(requests[0]._, 'messages.editMessage')
  assert.equal(requests[0].media.poll.closed, true)
  assert.equal(updates.length, 1)
})

test('addressless updates survive restart, hide voter identities and reject mismatched addresses', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'telegram-polls-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const store = await createPollAddressStore(directory, '123')
  await store.remember(String(pollId), address)
  const addresses = await createPollAddressStore(directory, '123')
  const events = []
  const methods = createPollMethods({}, {
    addresses, resolveMessage: async () => assert.fail('Unexpected lookup'),
    emit: async (...event) => events.push(event)
  })
  const update = { _: 'updateMessagePoll', pollId, results: { totalVoters: 2, recentVoters: [peer],
    results: [{ option: choice, voters: 2, chosen: true }] } }
  await methods.handleUpdate({ ...update, peer, msgId: 8 })
  await methods.handleUpdate({ ...update, pollId: Long.ONE })
  await methods.handleUpdate({ ...update, poll: { ...poll, multipleChoice: true } })
  await methods.handleUpdate(update)
  assert.deepEqual(events, [['telegram.poll.updated', {
    ...address, pollId: String(pollId), totalVoters: 2, results: [{ optionId: 'AA', voters: 2 }]
  }, true]])
  const pendingWrite = addresses.remember('1', { ...address, messageId: 8 })
  await methods.handleUpdate({ ...update, pollId: Long.ONE })
  await pendingWrite
  assert.equal(events.at(-1)[1].messageId, 8)
  assert.equal(events.at(-1)[1].pollId, '1')
})

test('a native address is checked against the actual poll before publishing its topic', async () => {
  const events = []
  const methods = createPollMethods({}, {
    addresses: { get: () => undefined, remember: async () => {} },
    resolveMessage: async value => {
      assert.deepEqual(value, { chatId: address.chatId, messageId: 7 })
      return { ok: true, found, topicId: 42 }
    },
    emit: async (...event) => events.push(event)
  })
  await methods.handleUpdate({ _: 'updateMessagePoll', peer, msgId: 7, topMsgId: 43, pollId, results: { totalVoters: 0 } })
  await methods.handleUpdate({ _: 'updateMessagePoll', peer, msgId: 7, topMsgId: 42, pollId,
    poll: { ...poll, closed: true }, results: { totalVoters: 0 } })
  assert.deepEqual(events, [['telegram.poll.updated', {
    ...address, pollId: String(pollId), closed: true, totalVoters: 0
  }, true]])
})
test('mtcute encodes the ordinary poll and closes the confirmed message in its topic', async () => {
  const { createTelegramClient } = await import('../src/telegram.mjs')
  const { createMessageMethods } = await import('../src/messages.mjs')
  const client = createTelegramClient({ apiId: 123, usePfs: true })
  const issuedPoll = { ...poll, answers: poll.answers.map((answer, i) => ({ ...answer, option: Uint8Array.of(17 + i) })) }
  const raw = { ...found.raw, date: 1760000000, message: '', media: { _: 'messageMediaPoll', poll: issuedPoll } }
  const reply = { ...raw, id: 9, media: undefined, out: false }
  const channel = { _: 'channel', id: peer.channelId, title: 'Test', forum: true, megagroup: true }
  const calls = []
  try {
    await client.prepare()
    client._client.storage.peers.getById = async () => ({ _: 'inputPeerChannel', channelId: peer.channelId, accessHash: Long.ONE })
    client._client.call = async request => {
      calls.push(request)
      if (request._ === 'channels.getMessages') {
        return { _: 'messages.channelMessages', messages: [raw, reply], chats: [channel], users: [] }
      }
      const updates = request._ === 'messages.sendMedia'
        ? [{ _: 'updateNewChannelMessage', message: raw }]
        : [{ _: 'updateMessagePoll', pollId, poll: { ...issuedPoll, closed: true }, results: { _: 'pollResults' } }]
      return { _: 'updates', updates, chats: [channel], users: [], date: raw.date, seq: 1 }
    }
    const addresses = await createPollAddressStore(undefined, '123')
    const messages = createMessageMethods(client, () => {}, { botId: '123' })
    const methods = createPollMethods(client, { ...messages, addresses })
    const input = { chatId: address.chatId, topicId: 42, replyToMessageId: 9, question: 'Which?', options: ['A', 'B'] }
    const created = await methods.sendPoll(input, { callerId: 'caller', appId: 'bot-app', callId: 'call-1' })
    assert.equal(created.ok, true)
    assert.equal(created.topicId, 42)
    assert.deepEqual(created.poll.options.map(option => option.id), ['EQ', 'Eg'])
    assert.deepEqual(await methods.closePoll(address), { ok: true })
    const [create, close] = calls.filter(request => request._ !== 'channels.getMessages')
    assert.equal(create._, 'messages.sendMedia')
    assert.equal(create.replyTo.replyToMsgId, 9)
    assert.equal(create.replyTo.topMsgId, 42)
    assert.equal(create.media._, 'inputMediaPoll')
    assert.equal(create.media.poll.question.text, 'Which?')
    assert.deepEqual(create.media.poll.answers.map(({ _, text }) => [_, text.text]), [['inputPollAnswer', 'A'], ['inputPollAnswer', 'B']])
    assert.equal(create.media.poll.quiz, false)
    assert.equal(close._, 'messages.editMessage')
    assert.equal(close.id, 7)
    assert.equal(close.media.poll.closed, true)
  } finally {
    await client.destroy()
  }
})
