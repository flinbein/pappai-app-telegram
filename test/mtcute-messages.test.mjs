import assert from 'node:assert/strict'
import test from 'node:test'
import { createMessageMethods } from '../src/messages.mjs'
import { createTelegramClient } from '../src/telegram.mjs'

test('actual mtcute sends a verified forum reply with the root in topMsgId', async () => {
  const client = createTelegramClient({ apiId: 123, usePfs: true })
  const base = client._client
  const channelId = 642
  const marked = '-1000000000642'
  const forum = { _: 'channel', id: channelId, megagroup: true, forum: true, title: 'Test' }
  const peer = { _: 'peerChannel', channelId }
  const raw = {
    _: 'message', id: 501, peerId: peer, message: 'Hello', date: 1760000000,
    replyTo: { _: 'messageReplyHeader', replyToMsgId: 40, replyToTopId: 42, forumTopic: true }
  }
  const messages = [raw]
  const calls = []
  try {
    await client.prepare()
    base.storage.peers.getById = async id => {
      assert.equal(id, Number(marked))
      return { _: 'inputPeerChannel', channelId }
    }
    base.call = async request => {
      calls.push(request)
      if (request._ === 'channels.getMessages') {
        return { _: 'messages.channelMessages', messages, chats: [forum], users: [] }
      }
      assert.equal(request._, 'messages.sendMessage')
      assert.equal(request.replyTo.replyToMsgId, 501)
      assert.equal(request.replyTo.topMsgId, 42)
      assert.equal(request.message, 'Reply')
      return { _: 'updates', updates: [{ _: 'updateNewChannelMessage',
        message: { ...raw, id: 502, message: 'Reply', out: true } }], chats: [forum], users: [],
        date: 1760000000, seq: 1 }
    }
    const methods = createMessageMethods(client, () => {})
    const blocked = await methods.send({ chatId: marked, topicId: 43, replyToMessageId: 501, text: 'Reply' })
    assert.deepEqual(blocked, { ok: false, code: 'message_unavailable' })
    assert.deepEqual(calls.map(call => call._), ['channels.getMessages'])
    const sent = await methods.send({ chatId: marked, topicId: 42, replyToMessageId: 501, text: 'Reply' })
    assert.equal(sent.ok, true)
    assert.equal(sent.message.topicId, 42)
    assert.deepEqual(calls.map(call => call._), ['channels.getMessages', 'channels.getMessages', 'messages.sendMessage'])
  } finally {
    await client.destroy()
  }
})

test('mtcute sends revoke for an incoming private message and confirms messageEmpty', async () => {
  const client = createTelegramClient({ apiId: 123, usePfs: true })
  const base = client._client
  const chatId = 42
  const messageId = 501
  const calls = []
  const raw = {
    _: 'message', id: messageId, peerId: { _: 'peerUser', userId: chatId },
    message: 'A message written by the user', date: 1760000000
  }
  try {
    await client.prepare()
    base.storage.peers.getById = async () => ({ _: 'inputPeerUser', userId: chatId, accessHash: 1n })
    base.call = async request => {
      calls.push(request)
      if (request._ === 'messages.deleteMessages') return { _: 'messages.affectedMessages', pts: 2, ptsCount: 1 }
      assert.equal(request._, 'messages.getMessages')
      const messages = calls.length === 1 ? [raw] : [{ _: 'messageEmpty', id: messageId }]
      return { _: 'messages.messages', messages, chats: [], users: [] }
    }
    const methods = createMessageMethods(client, () => {})
    assert.deepEqual(await methods.delete({ chatId: String(chatId), messageId }), { ok: true })
    assert.deepEqual(calls.map(call => call._), [
      'messages.getMessages', 'messages.deleteMessages', 'messages.getMessages'
    ])
    assert.deepEqual(calls[1], { _: 'messages.deleteMessages', id: [messageId], revoke: true })
  } finally {
    await client.destroy()
  }
})
