import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { createMessageMethods } from '../src/messages.mjs'
import { runBotProcess } from '../src/pappai.mjs'
import { createTelegramClient } from '../src/telegram.mjs'
import { createTransferMethods } from '../src/transfer.mjs'

const source = { chatId: '-1000000000642', topicId: 42, messageIds: [503, 501] }
const destination = { chatId: '-1000000000643', topicId: 9 }
const input = { source, destination }
const context = { appId: 'app', callerId: 'caller', callId: 'call' }
const channelId = address => -Number(address.chatId) - 1e12
const peerId = address => ({ _: 'peerChannel', channelId: channelId(address) })
const rawChat = address => ({
  _: 'channel', id: channelId(address), megagroup: true, forum: true, title: 'Forum'
})
const rawMessage = (address, id, fields) => ({
  _: 'message', id, peerId: peerId(address), message: 'Hello', date: 1760000000,
  replyTo: { _: 'messageReplyHeader', replyToMsgId: address.topicId, forumTopic: true },
  ...fields
})

function setup({ editSource = messages => messages, sourceProtected = false, skipFirst = false,
  wrongDestination = false, rejectTopic = false, rejection } = {}) {
  const calls = []
  const events = []
  const addresses = [source, destination]
  const client = {
    async getPeer(chatId) {
      const address = addresses.find(address => address.chatId === String(chatId))
      return { id: chatId, raw: { ...rawChat(address), noforwards: address === source && sourceProtected },
        inputPeer: { _: 'inputPeerChannel', channelId: channelId(address) } }
    },
    async getForumTopicsById(chatId, id) {
      const address = addresses.find(address => address.chatId === String(chatId))
      assert.equal(id, address.topicId)
      return address === destination && rejectTopic ? [null] : [{ id, raw: { peer: peerId(address) } }]
    },
    async getMessages(chatId, ids) {
      assert.equal(chatId, Number(source.chatId))
      return editSource(ids.map(id => ({ raw: rawMessage(source, id), chat: { isForum: true, raw: rawChat(source) } })))
    },
    handleClientUpdate() {},
    async call(request) {
      calls.push(request)
      if (rejection) throw Object.assign(new Error('Telegram rejected the request'), { text: rejection })
      const { randomId } = request
      return {
        _: 'updates', users: [], chats: addresses.map(rawChat), seq: 1, date: 1760000000,
        updates: [
          { _: 'updateMessageID', randomId: randomId[1], id: 802 },
          { _: 'updateNewChannelMessage', message: rawMessage(destination, 802, { out: true }), pts: 2, ptsCount: 1 },
          ...(!skipFirst ? [
            { _: 'updateMessageID', randomId: randomId[0], id: 801 },
            { _: 'updateNewChannelMessage', message: rawMessage(wrongDestination ? source : destination, 801, { out: true }), pts: 3, ptsCount: 1 }
          ] : [])
        ]
      }
    }
  }
  const items = createMessageMethods(client, (...event) => events.push(event), { botId: '17' })
  return { methods: createTransferMethods(client, items), calls, events }
}

test('natively copies a batch to the verified topic and returns only confirmed destination addresses', async () => {
  const { methods, calls, events } = setup()
  assert.deepEqual(await methods.copy(input, context), { ok: true, messages: [
    { ...destination, messageId: 801 }, { ...destination, messageId: 802 }
  ] })
  const [request] = calls
  assert.equal(calls.length, 1)
  assert.equal(request._, 'messages.forwardMessages')
  assert.equal(request.dropAuthor, true)
  assert.equal(request.topMsgId, 9)
  assert.deepEqual(request.id, [503, 501])
  assert.equal(request.fromPeer.channelId, 642)
  assert.equal(request.toPeer.channelId, 643)
  assert.deepEqual(events.map(([message, origin]) => [message.raw.id, origin]), [[801, 'pappai'], [802, 'pappai']])
})

test('forwards a native special message and retains attribution while copy rejects it', async () => {
  const { methods, calls } = setup({
    editSource: messages => {
      messages[0].raw.media = { _: 'messageMediaDice', emoticon: '🎲', value: 4 }
      return messages
    }
  })
  assert.deepEqual(await methods.copy(input, context), { ok: false, code: 'unsupported_message' })
  assert.equal(calls.length, 0)
  assert.equal((await methods.forward(input, context)).ok, true)
  assert.notEqual(calls[0].dropAuthor, true)
})

test('checks every source and destination topic before the write', async () => {
  const corrupt = fields => messages => {
    Object.assign(messages[1].raw, fields)
    return messages
  }
  for (const [options, code] of [
    [{ editSource: corrupt({ peerId: peerId(destination) }) }, 'message_unavailable'],
    [{ editSource: corrupt({ replyTo: { _: 'messageReplyHeader', forumTopic: true, replyToMsgId: 33 } }) },
      'message_unavailable'],
    [{ rejectTopic: true }, 'topic_unavailable']
  ]) {
    const { methods, calls } = setup(options)
    assert.deepEqual(await methods.copy(input, context), { ok: false, code })
    assert.deepEqual(await methods.forward(input, context), { ok: false, code })
    assert.equal(calls.length, 0)
  }
})

test('leaves content protection to Telegram', async () => {
  const protect = messages => {
    messages[1].raw.noforwards = true
    return messages
  }
  for (const options of [{ sourceProtected: true }, { editSource: protect }]) {
    const { methods, calls } = setup(options)
    assert.equal((await methods.forward(input, context)).ok, true)
    assert.equal(calls.length, 1)
  }
})

test('reports only verified mapped messages after partial or inconsistent Telegram updates', async () => {
  for (const options of [{ skipFirst: true }, { wrongDestination: true }]) {
    const { methods, events } = setup(options)
    assert.deepEqual(await methods.forward(input, context), {
      ok: false, code: 'partial_transfer', messages: [{ ...destination, messageId: 802 }]
    })
    assert.deepEqual(events.map(([message]) => message.raw.id), [802])
  }
})

test('preserves Telegram content protection when it changes after lookup', async () => {
  const { methods, calls, events } = setup({ rejection: 'CHAT_FORWARDS_RESTRICTED' })
  assert.deepEqual(await methods.copy(input, context), { ok: false, code: 'protected_content' })
  assert.equal(calls.length, 1)
  assert.equal(events.length, 0)
})

test('validates input and keeps random IDs stable for a retry of the same scoped call', async () => {
  const { methods, calls } = setup()
  for (const bad of [
    { ...input, source: { ...source, messageIds: [503, 503] } },
    { ...input, destination: { ...destination, replyToMessageId: 99 } },
    { ...input, retryOfCallId: '', idempotencyKey: 'key' }
  ]) {
    assert.deepEqual(await methods.copy(bad, context), { ok: false, code: 'invalid_input' })
  }
  assert.equal(calls.length, 0)
  await methods.copy(input, context)
  await methods.copy({ ...input, retryOfCallId: 'call' }, { ...context, callId: 'second' })
  await methods.forward(input, context)
  const ids = calls.map(call => call.randomId.map(id => id.toString()))
  assert.deepEqual(ids[0], ids[1])
  assert.notEqual(ids[0][0], ids[0][1])
  assert.notDeepEqual(ids[0], ids[2])
})

test('pappai forwards a single scoped message through the configured mtcute client', async () => {
  const client = createTelegramClient({ apiId: 123, usePfs: true })
  const accessHash = 1n
  const chats = [source, destination].map(address => ({ ...rawChat(address), accessHash }))
  const calls = []
  await client.prepare()
  client._client.storage.peers.getById = async id => ({
    _: 'inputPeerChannel', channelId: -id - 1e12, accessHash
  })
  client._client.call = async request => {
    calls.push(request)
    if (request._ === 'channels.getChannels') return { _: 'messages.chats', chats }
    if (request._ === 'messages.getForumTopicsByID') {
      const peer = { _: 'peerChannel', channelId: request.peer.channelId }
      return { _: 'messages.forumTopics', topics: [{ _: 'forumTopic', id: request.topics[0], peer }],
        users: [], chats, messages: [], pts: 1, count: 1 }
    }
    if (request._ === 'channels.getMessages') {
      assert.equal(request.channel.channelId, 642)
      return { _: 'messages.channelMessages', messages: [rawMessage(source, 501)], users: [], chats, pts: 1, count: 1 }
    }
    assert.equal(request._, 'messages.forwardMessages')
    return { _: 'updates', updates: [
      { _: 'updateMessageID', randomId: request.randomId[0], id: 801 },
      { _: 'updateNewChannelMessage', message: rawMessage(destination, 801, { out: true }), pts: 2, ptsCount: 1 }
    ], users: [], chats, date: 1760000000, seq: 1 }
  }
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const messages = createTransferMethods(client, createMessageMethods(client, () => {}, { botId: '17' }))
  const done = runBotProcess({
    input: stdin, output: stdout,
    createConnection: () => ({ messages, async start() {}, async stop() {} })
  })
  const deliver = frame => stdin.write(JSON.stringify(frame) + '\n')
  const result = new Promise(resolve => stdout.on('data', bytes => {
    const frame = JSON.parse(bytes.toString())
    if (frame.method === 'me') deliver({ id: frame.id, result: { id: 'my-app' } })
    if (frame.id === 'scoped') resolve(frame)
  }))
  try {
    deliver({ id: 'scoped', method: 'telegram.message.forward', params: {
      input: { source: { ...source, messageIds: [501] }, destination }, call: { id: 'call-scoped', from: 'caller', lent: null } } })
    assert.deepEqual(await result, { id: 'scoped', result: { ok: true, messages: [{ ...destination, messageId: 801 }] } })
    assert.equal(calls.at(-1)._, 'messages.forwardMessages')
    assert.equal(calls.at(-1).topMsgId, 9)
    assert.deepEqual(calls.at(-1).id, [501])
  } finally {
    stdin.end()
    await done
    await client.destroy()
  }
})
