import assert from 'node:assert/strict'
import { readdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import Long from 'long'
import { createMediaSendMethods, runMessageStream } from '../src/media-send.mjs'
import { createTelegramClient } from '../src/telegram.mjs'
import { Photo, RawDocument } from '@mtcute/node'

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
    readDelegated: (context, path) => {
      calls.push('read ' + path)
      assert.equal(context.files.lent, 'lent-lease')
      return Readable.from([Buffer.from([0, 254, 1, 2, 3])])
    }
  })
  try {
    const result = await methods.sendMedia({ ...address, media }, {
      ...context,
      files: { lent: 'lent-lease', read: () => assert.fail('readDelegated replaces the lease read') }
    })
    assert.deepEqual(result, sent)
    assert.deepEqual(calls, ['address', 'read /tmp/image.jpg'])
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
  const call = { ...context, files: { read: () => assert.fail('Unexpected file operation') } }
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
    readDelegated: (_, path) => Readable.from([Buffer.from(path)])
  })
  try {
    const data = { ...address, items: [media, { ...media, source: { type: 'file', path: '/tmp/other.jpg' } }] }
    const call = { ...context, files: { read: () => assert.fail('readDelegated replaces the lease read') } }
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


test('message stream consumes complete large UTF-8 JSON and keeps address from the call', async () => {
  const text = '📎'.repeat(4096)
  const input = Readable.from([Buffer.from(JSON.stringify({ text }))])
  const result = await runMessageStream({
    ...context, method: 'telegram.message.sendStream', data: address, input,
    signal: new AbortController().signal, getAppId: () => 'bot-app'
  }, {
    async send(data, ctx) {
      assert.deepEqual(data, { ...address, text })
      assert.equal(ctx.callerId, context.callerId)
      return sent
    }
  })
  assert.deepEqual(result, sent)
})

test('message stream detects revocation before sending the complete input', async () => {
  const cancel = new AbortController()
  cancel.abort()
  const result = await runMessageStream({
    ...context, method: 'telegram.message.sendStream', data: address,
    input: Readable.from(['{"text":"hello"}']), signal: cancel.signal
  }, { send: () => assert.fail('Unexpected Telegram write') })
  assert.deepEqual(result, fail('outcome_unknown'))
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
      ...context, files: { read: () => Readable.from([bytes]) }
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

test('message stream rejects injected address, rich payload through a text method, and malformed bytes', async () => {
  for (const body of [
    Buffer.from('{"text":"hello","chatId":"123"}'),
    Buffer.from(JSON.stringify({ rich: { format: 'markdown', body: 'hello' } })),
    Buffer.from([0xff]),
    Buffer.from('{"text":')
  ]) {
    const result = await runMessageStream({
      ...context, method: 'telegram.message.sendStream', data: address,
      input: Readable.from([body]), signal: new AbortController().signal
    }, { send: () => assert.fail('Unexpected Telegram write') })
    assert.deepEqual(result, fail('invalid_input'))
  }
})

const photoFileId = new Photo({ _: 'photo', id: Long.fromInt(11), accessHash: Long.fromInt(22), fileReference: Uint8Array.of(1, 2),
  date: 1, dcId: 2, sizes: [{ _: 'photoSize', type: 'y', w: 10, h: 10, size: 100 }] }).fileId
const videoFileId = new RawDocument({ _: 'document', id: Long.fromInt(33), accessHash: Long.fromInt(44), fileReference: Uint8Array.of(3),
  date: 1, mimeType: 'video/mp4', size: Long.fromInt(5), dcId: 2, attributes: [{ _: 'documentAttributeVideo', duration: 1, w: 2, h: 2 }] }).fileId

function remoteMethods(sentInputs, payloads) {
  return createMediaSendMethods({
    async sendMedia(_, input) { sentInputs.push(input); return 53 }
  }, {
    prepareSend: async () => verified,
    completeSend: async () => sent,
    formatText: text => text,
    formatButtons: () => undefined,
    randomId: (_, data, ctx, payload) => { payloads.push(payload); return 'stable' },
    readDelegated: () => assert.fail('A remote source reads no caller file')
  })
}

test('media from a URL or a file_id is sent without reading a caller file', async () => {
  const inputs = []
  const methods = remoteMethods(inputs, [])
  const call = { ...context }
  assert.deepEqual(await methods.sendMedia({ ...address,
    media: { type: 'photo', source: { type: 'url', url: 'https://example.com/a.jpg' } } }, call), sent)
  assert.deepEqual(await methods.sendMedia({ ...address,
    media: { type: 'photo', source: { type: 'fileId', fileId: photoFileId } } }, call), sent)
  assert.deepEqual(await methods.sendMedia({ ...address,
    media: { type: 'video', source: { type: 'fileId', fileId: videoFileId } } }, call), sent)
  assert.equal(inputs[0].type, 'photo')
  assert.equal(inputs[0].file, 'https://example.com/a.jpg')
  assert.equal(inputs[1].file, photoFileId)
  assert.equal(inputs[2].file, videoFileId)
})

test('a non-https URL or a malformed or mismatched file_id is rejected before any Telegram call', async () => {
  const inputs = []
  const methods = remoteMethods(inputs, [])
  for (const source of [
    { type: 'url', url: 'http://example.com/a.jpg' },
    { type: 'url', url: 'file:///etc/passwd' },
    { type: 'url', url: 'https://example.com/' + 'a'.repeat(2048) },
    { type: 'fileId', fileId: 'zzz' },
    { type: 'fileId', fileId: videoFileId },
    { type: 'url', url: 'https://example.com/a.jpg', path: '/tmp/a' }
  ]) {
    assert.deepEqual(await methods.sendMedia({ ...address, media: { type: 'photo', source } }, context), fail('invalid_input'),
      JSON.stringify(source))
  }
  assert.deepEqual(inputs, [])
})

test('a retried remote media send derives the same random id payload from its source', async () => {
  const payloads = []
  const methods = remoteMethods([], payloads)
  const data = { ...address, media: { type: 'photo', source: { type: 'url', url: 'https://example.com/a.jpg' } } }
  await methods.sendMedia(data, context)
  await methods.sendMedia(data, { ...context, callId: 'again' })
  await methods.sendMedia({ ...data, media: { type: 'photo', source: { type: 'url', url: 'https://example.com/b.jpg' } } }, context)
  assert.deepEqual(payloads[0], payloads[1])
  assert.notDeepEqual(payloads[0], payloads[2])
})
