import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable, Writable } from 'node:stream'
import test from 'node:test'
import Long from 'long'
import { createMediaSendMethods, runMessageStream } from '../src/media-send.mjs'
import { createTelegramClient } from '../src/telegram.mjs'

const address = { chatId: '-1001234567890', topicId: 31, replyToMessageId: 24 }
const media = { type: 'photo', source: { type: 'file', path: '/tmp/image.jpg' }, caption: { text: '📎 file' } }
const options = { replyTo: 24, threadId: 31 }
const verified = { ok: true, chat: Number(address.chatId), topicId: 31, options }
const sent = { ok: true, message: { messageId: 53 } }
const context = { callId: 'invocation', callerId: 'app' }
const fail = code => ({ ok: false, code })

test('sendMedia stages only a delegated file after destination verification and cleans it up', async () => {
  const stagingRoot = await mkdtemp(join(tmpdir(), 'telegram-media-test-'))
  const calls = []
  let uploaded
  const client = {
    async sendMedia(chat, input, params) {
      assert.equal(chat, verified.chat)
      assert.equal(params.threadId, 31)
      assert.equal(params.randomId, 'stable')
      assert.equal(input.fileName, 'image.jpg')
      assert.equal(input.caption, '📎 file')
      assert.equal(input.fileSize, 5)
      uploaded = await input.file.toArray().then(Buffer.concat)
      return 53
    }
  }
  const methods = createMediaSendMethods(client, {
    prepareSend: async () => { calls.push('address'); return verified },
    completeSend: async (_, id) => { assert.equal(id, 53); return sent },
    formatText: text => text,
    formatButtons: () => undefined,
    randomId: (_, data, ctx, payload) => {
      assert.equal(ctx.callId, 'invocation')
      assert.match(payload.contentHash, /^[a-f0-9]{64}$/)
      return 'stable'
    },
    stagingRoot,
    readDelegated: handle => {
      assert.equal(handle, 'read-handle')
      return Readable.from([Buffer.from([0, 254, 1, 2, 3])])
    }
  })
  try {
    const result = await methods.sendMedia({ ...address, media }, {
      ...context,
      request: async (method, params) => {
        calls.push(method)
        assert.deepEqual(params, { callId: 'invocation', path: '/tmp/image.jpg', mode: 'read' })
        return { handle: 'read-handle' }
      }
    })
    assert.deepEqual(result, sent)
    assert.deepEqual(calls, ['address', 'files.open'])
    assert.deepEqual(uploaded, Buffer.from([0, 254, 1, 2, 3]))
    assert.deepEqual(await readdir(stagingRoot), [])
  } finally {
    await rm(stagingRoot, { recursive: true, force: true })
  }
})

test('sendMedia refuses malformed sources and unauthorized topics before reading a file', async () => {
  const methods = createMediaSendMethods({}, {
    prepareSend: async () => fail('message_unavailable'),
    formatText: text => text,
    formatButtons: () => undefined
  })
  const call = { ...context, request: () => assert.fail('Unexpected file operation') }
  assert.deepEqual(await methods.sendMedia({ ...address, media }, call), fail('message_unavailable'))
  for (const source of [
    { type: 'file', path: '/tmp/../secret' },
    { type: 'file', path: 'file:/tmp/image.jpg' },
    { type: 'message', chatId: '-1009999999999', messageId: 3 }
  ]) {
    assert.deepEqual(await methods.sendMedia({ ...address, media: { ...media, source } }, call), fail('invalid_input'))
  }
})

test('album uses per-item IDs and returns results in submitted order despite reordered Telegram updates', async () => {
  const stagingRoot = await mkdtemp(join(tmpdir(), 'telegram-album-test-'))
  const published = []
  const requests = []
  const peer = { _: 'inputPeerChannel', channelId: 1234567890 }
  const message = id => ({ _: 'message', id, peerId: { _: 'peerChannel', channelId: peer.channelId },
    date: 1760000000, message: '', out: true })
  const client = {
    resolvePeer: async () => peer,
    _normalizeInputMedia: async (input, config, upload) => {
      assert.equal(config.uploadPeer, peer)
      assert.equal(upload, true)
      await input.file.toArray()
      return { _: 'inputMediaPhoto', id: input.fileName }
    },
    async call(request) {
      requests.push(request)
      return { _: 'updates', date: 1760000000, seq: 1, chats: [], users: [], updates: [
        { _: 'updateMessageID', id: 54, randomId: Long.fromInt(2) },
        { _: 'updateNewChannelMessage', message: message(54) },
        { _: 'updateMessageID', id: 53, randomId: Long.fromInt(1) },
        { _: 'updateNewChannelMessage', message: message(53) }
      ] }
    },
    handleClientUpdate: () => {}
  }
  const methods = createMediaSendMethods(client, {
    prepareSend: async () => verified,
    completeSend: async (_, item, topicId, confirm) => {
      assert.equal(topicId, 31)
      confirm({ confirmedId: item.raw.id })
      return { ok: true, message: { messageId: item.raw.id } }
    },
    formatText: text => text,
    randomId: (_, data, ctx, payload) => {
      assert.equal(data.topicId, 31)
      assert.equal(ctx.callId, 'invocation')
      assert.equal(payload.items.length, 2)
      assert.notEqual(payload.items[0].contentHash, payload.items[1].contentHash)
      return Long.fromInt(payload.index + 1)
    },
    publish: item => published.push(item.confirmedId),
    telegramFailure: error => { throw error },
    stagingRoot,
    readDelegated: handle => Readable.from([Buffer.from(handle)])
  })
  try {
    const data = { ...address, items: [media, { ...media, source: { type: 'file', path: '/tmp/other.jpg' } }] }
    const call = { ...context, request: async (_, { path }) => ({ handle: path }) }
    assert.deepEqual(await methods.sendAlbum(data, call), {
      ok: true, messages: [{ messageId: 53 }, { messageId: 54 }]
    })
    assert.deepEqual(published, [53, 54])
    assert.equal(requests[0]._, 'messages.sendMultiMedia')
    assert.equal(requests[0].replyTo.topMsgId, 31)
    assert.deepEqual(requests[0].multiMedia.map(item => item.randomId.toNumber()), [1, 2])
    assert.deepEqual(await readdir(stagingRoot), [])
  } finally {
    await rm(stagingRoot, { recursive: true, force: true })
  }
})

function spawnResponse(bytes, inputStatus = 0) {
  let result
  let watcher
  const actions = []
  return {
    get result() { return result }, actions,
    cancel() { watcher.emit('close', 1) },
    spawn(command, [response, id, action, code]) {
      assert.equal(command, 'pappai')
      assert.equal(response, 'response')
      assert.equal(id, context.callId)
      actions.push(action === 'exit' ? [action, code] : [action])
      const child = new EventEmitter()
      child.kill = () => { queueMicrotask(() => child.emit('close', null)); return true }
      if (action === 'stdin') {
        child.stdout = Readable.from([bytes])
        child.stdout.once('end', () => child.emit('close', inputStatus))
      } else if (action === 'term') {
        watcher = child
        child.stdout = Readable.from(['{"cols":80,"rows":24}\n'])
      } else if (action === 'stdout') {
        child.stdin = new Writable({ write(chunk, _, callback) { result = JSON.parse(chunk); callback() } })
        child.stdin.once('finish', () => child.emit('close', 0))
      } else {
        queueMicrotask(() => child.emit('close', 0))
      }
      return child
    }
  }
}

test('message stream consumes complete large UTF-8 JSON and keeps address from the call', async () => {
  const text = '📎'.repeat(4096)
  const pipe = spawnResponse(Buffer.from(JSON.stringify({ text })))
  await runMessageStream({ ...context, method: 'telegram.message.sendStream', data: address }, {
    async send(data, ctx) {
      assert.deepEqual(data, { ...address, text })
      assert.equal(ctx.callerId, context.callerId)
      return sent
    }
  }, pipe.spawn)
  assert.deepEqual(pipe.result, sent)
  assert.deepEqual(pipe.actions, [['stdin'], ['term'], ['stdout'], ['exit', '0']])
})

test('message stream detects revocation after accepting the complete input', async () => {
  const pipe = spawnResponse(Buffer.from('{"text":"hello"}'))
  await runMessageStream({ ...context, method: 'telegram.message.sendStream', data: address }, {
    async send(_, { signal }) {
      assert.equal(signal.aborted, false)
      const aborted = new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
      pipe.cancel()
      await aborted
      return fail('outcome_unknown')
    }
  }, pipe.spawn)
  assert.equal(pipe.result, undefined)
  assert.deepEqual(pipe.actions, [['stdin'], ['term'], ['exit', '1']])
})

test('mtcute encodes a binary photo and rich markdown without changing captions or reply routing', async () => {
  const stagingRoot = await mkdtemp(join(tmpdir(), 'telegram-media-sdk-'))
  const client = createTelegramClient({ apiId: 123, usePfs: true })
  const bytes = Buffer.from([255, 216, 255, 224, 18, 19, 20])
  const peer = { _: 'peerChannel', channelId: 1234567890 }
  const photos = []
  const richMessages = []
  const chunks = []
  const raw = { _: 'message', id: 53, peerId: peer, out: true, date: 1760000000, message: '' }
  const caption = { text: '📎 file', entities: [{ type: 'bold', offset: 3, length: 4 }] }
  try {
    await client.prepare()
    const base = client._client
    await base.storage.self.store({ userId: 123, isBot: true, isPremium: false, usernames: [] })
    base.storage.peers.getById = async () => ({ _: 'inputPeerChannel', channelId: 1234567890 })
    base.getPoolSize = async () => 1
    base.call = async rpc => {
      if (rpc._ === 'upload.saveFilePart') {
        chunks.push(Buffer.from(rpc.bytes))
        return true
      }
      if (rpc._ === 'messages.sendMedia') photos.push(rpc)
      else if (rpc._ === 'messages.sendMessage') richMessages.push(rpc)
      else assert.fail('Unexpected Telegram call ' + rpc._)
      return { _: 'updates', updates: [{ _: 'updateNewChannelMessage', message: raw }],
        chats: [], users: [], date: raw.date, seq: 1 }
    }
    const methods = createMediaSendMethods(client, {
      prepareSend: async () => verified,
      completeSend: async (_, message) => {
        assert.equal(message.raw.id, 53)
        return sent
      },
      formatText: (text, entities) => ({ text, entities: entities.map(({ offset, length }) =>
        ({ _: 'messageEntityBold', offset, length })) }),
      formatButtons: () => undefined,
      randomId: () => undefined,
      telegramFailure: error => { throw error },
      stagingRoot,
      readDelegated: () => Readable.from([bytes])
    })
    assert.deepEqual(await methods.sendMedia({ ...address, media: { ...media, caption, mimeType: 'image/jpeg' } }, {
      ...context, request: async () => ({ handle: 'read-handle' })
    }), sent)
    assert.deepEqual(await methods.sendRich({ ...address, rich: { format: 'markdown', body: '## Heading' } }, context), sent)
    assert.deepEqual(chunks, [bytes])
    assert.equal(photos.length, 1)
    assert.equal(photos[0].media.file.name, 'image.jpg')
    assert.equal(photos[0].message, '📎 file')
    assert.deepEqual(photos[0].entities, [{ _: 'messageEntityBold', offset: 3, length: 4 }])
    assert.equal(photos[0].replyTo.topMsgId, 31)
    assert.equal(richMessages.length, 1)
    assert.equal(richMessages[0].richMessage._, 'inputRichMessageMarkdown')
    assert.equal(richMessages[0].richMessage.markdown, '## Heading')
    assert.equal(richMessages[0].replyTo.topMsgId, 31)
  } finally {
    await client.destroy()
    await rm(stagingRoot, { recursive: true, force: true })
  }
})

test('message stream rejects injected address, rich payload through a text method, and an interrupted input', async () => {
  for (const [body, code] of [
    [Buffer.from('{"text":"hello","chatId":"123"}'), 0],
    [Buffer.from(JSON.stringify({ rich: { format: 'markdown', body: 'hello' } })), 0],
    [Buffer.from([0xff]), 0],
    [Buffer.from('{"text":"hello"}'), 1]
  ]) {
    const pipe = spawnResponse(body, code)
    await runMessageStream({ ...context, method: 'telegram.message.sendStream', data: address }, {
      send: () => assert.fail('Unexpected Telegram write')
    }, pipe.spawn)
    assert.deepEqual(pipe.result, fail('invalid_input'))
  }
})
