import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { describeAttachments } from '../src/media-download.mjs'
import { createMediaSendMethods } from '../src/media-send.mjs'
import { createMessageMethods, inlineButtons } from '../src/messages.mjs'
import { createTelegramClient } from '../src/telegram.mjs'
import { RawDocument } from '@mtcute/node'
import Long from 'long'

const channelId = 1234567890
const peerId = { _: 'peerChannel', channelId }
const destination = { chatId: '-1001234567890', messageId: 53, topicId: 31 }
const sourceMessage = { chatId: '-1000000000642', messageId: 501, topicId: 42 }
const buttons = { _: 'replyInlineMarkup', rows: [] }
const result = { ok: true, message: { messageId: 53 } }
const fail = code => ({ ok: false, code })
const bytes = Buffer.from([255, 216, 255, 224, 18, 19, 20])
const photo = (id, reference) => ({
  _: 'photo', id, accessHash: 456n, fileReference: Uint8Array.of(reference), date: 1760000000, dcId: 2,
  sizes: [{ _: 'photoSize', type: 'x', w: 640, h: 480, size: 10 }], videoSizes: []
})
const richMessage = photos => ({ _: 'richMessage', blocks: [], photos, documents: [] })
const rawMessage = (address, photos, extra = {}) => ({
  _: 'message', id: address.messageId, out: true, date: 1760000000, message: '',
  peerId: { _: 'peerChannel', channelId: -Number(address.chatId) - 1e12 },
  replyTo: { _: 'messageReplyHeader', forumTopic: true, replyToTopId: address.topicId, replyToMsgId: address.topicId },
  richMessage: richMessage(photos), replyMarkup: buttons, ...extra
})
const attachmentId = raw => describeAttachments({ raw })[0].attachmentId
const reused = (raw, type = 'message') => ({ type: 'photo', source: { type, attachmentId: attachmentId(raw) } })
const fresh = { type: 'photo', source: { type: 'file', path: '/tmp/image.jpg' } }
const html = '<tg-slideshow><img src="tg://photo?id=old"><img src="tg://photo?id=new"></tg-slideshow><tg-map lat="35" long="33" zoom="8"/>'
const failIfCalled = () => assert.fail('Unexpected Telegram write')

test('mtcute encodes a mixed rich edit and preserves the message keyboard and markup', async () => {
  const client = createTelegramClient({ apiId: 123, usePfs: true })
  const stagingRoot = await mkdtemp(join(tmpdir(), 'telegram-rich-sdk-'))
  const existing = rawMessage(destination, [photo(123n, 1)])
  const sent = []
  const chunks = []
  try {
    await client.prepare()
    const base = client._client
    await base.storage.self.store({ userId: 123, isBot: true, isPremium: false, usernames: [] })
    base.storage.peers.getById = async () => ({ _: 'inputPeerChannel', channelId })
    base.getPoolSize = async () => 1
    base.call = async rpc => {
      if (rpc._ === 'upload.saveFilePart') {
        chunks.push(Buffer.from(rpc.bytes))
        return true
      }
      if (rpc._ === 'messages.uploadMedia') return { _: 'messageMediaPhoto', photo: photo(200n, 9) }
      assert.equal(rpc._, 'messages.editMessage')
      sent.push(rpc)
      return { _: 'updates', updates: [{ _: 'updateEditChannelMessage', message: { ...existing, peerId } }],
        chats: [], users: [], date: existing.date, seq: 1 }
    }
    const methods = createMediaSendMethods(client, {
      prepareEdit: async () => ({ ok: true, chat: Number(destination.chatId), topicId: 31, found: { raw: existing } }),
      completeEdit: async (_, message) => {
        assert.equal(message.raw.id, 53)
        return result
      },
      formatButtons: inlineButtons,
      telegramFailure: error => { throw error },
      stagingRoot,
      readDelegated: (context, path) => context.files.read(path)
    })
    const data = { ...destination, rich: { format: 'html', body: html, attachments: { old: reused(existing), new: fresh } } }
    const before = structuredClone(data)
    assert.deepEqual(await methods.editRich(data, {
      callId: 'invocation',
      files: {
        read(path) {
          assert.equal(path, '/tmp/image.jpg')
          return Readable.from([Buffer.from(bytes)])
        }
      }
    }), result)
    assert.deepEqual(data, before)
    assert.deepEqual(chunks, [bytes])
    assert.deepEqual(sent[0].replyMarkup, buttons)
    assert.equal(sent[0].richMessage._, 'inputRichMessageHTML')
    assert.equal(sent[0].richMessage.html, html)
    assert.deepEqual(sent[0].richMessage.files.map(file => [file._, file.id, file.photo.id, file.photo.fileReference[0]]),
      [['inputRichFilePhoto', 'old', 123n, 1], ['inputRichFilePhoto', 'new', 200n, 9]])
    assert.deepEqual(await readdir(stagingRoot), [])
  } finally {
    await client.destroy()
    await rm(stagingRoot, { recursive: true, force: true })
  }
})

test('a stream rich edit can reuse its target attachment without a delegated file', async () => {
  const existing = rawMessage(destination, [photo(123n, 1)])
  const methods = createMediaSendMethods({
    async editMessage({ richMessage: input }) {
      assert.equal(input.attachments.old.id, 123n)
      return { raw: existing }
    }
  }, {
    prepareEdit: async () => ({ ok: true, found: { raw: existing } }),
    completeEdit: async () => result,
    formatButtons: inlineButtons
  })
  const data = { ...destination, rich: { format: 'markdown', body: '![](tg://photo?id=old)', attachments: { old: reused(existing) } } }
  assert.deepEqual(await methods.editRich(data, { streamMode: 'pipe' }), result)
  data.rich.attachments.old = fresh
  assert.deepEqual(await methods.editRich(data, { streamMode: 'pipe', files: { read: failIfCalled }, callId: 'test' }), fail('file_read_failed'))
})

test('rich reuse verifies the explicit source and refreshes an expired reference once', async () => {
  const references = []
  const existing = rawMessage(sourceMessage, [photo(123n, 1)])
  let reads = 0
  const client = {
    async getMessages(chat, [id]) {
      assert.equal(chat, Number(sourceMessage.chatId))
      assert.equal(id, sourceMessage.messageId)
      return [{ raw: rawMessage(sourceMessage, [photo(123n, ++reads)]) }]
    },
    async sendRichMessage(_, { content, randomId }) {
      assert.equal(randomId, 'stable')
      assert.equal(content.content, '![](tg://photo?id=old)')
      const { id, fileReference } = content.attachments.old
      assert.equal(id, 123n)
      references.push(fileReference[0])
      if (references.length === 1) throw { text: 'FILE_REFERENCE_0_EXPIRED' }
      return {}
    }
  }
  const messages = createMessageMethods(client)
  const methods = createMediaSendMethods(client, {
    ...messages,
    prepareSend: async () => ({ ok: true }),
    completeSend: async () => result,
    randomId: () => 'stable',
    formatButtons: inlineButtons
  })
  const data = { chatId: destination.chatId, topicId: destination.topicId, sourceMessage,
    rich: { format: 'markdown', body: '![](tg://photo?id=old)', attachments: { old: reused(existing) } } }
  assert.deepEqual(await methods.sendRichFromMessage(data), result)
  assert.deepEqual(references, [1, 2])
})

test('rich reuse leaves content protection to Telegram', async () => {
  const sent = []
  const client = {
    getMessages: async () => [{ raw: { ...rawMessage(sourceMessage, [photo(123n, 1)]), noforwards: true },
      chat: { hasContentProtection: true } }],
    async sendRichMessage(_, { content }) { sent.push(content.attachments.old.id); return {} }
  }
  const methods = createMediaSendMethods(client, {
    ...createMessageMethods(client),
    prepareSend: async () => ({ ok: true }),
    completeSend: async () => result,
    randomId: () => 'stable',
    formatButtons: inlineButtons
  })
  const existing = rawMessage(sourceMessage, [photo(123n, 1)])
  const data = { chatId: destination.chatId, topicId: destination.topicId, sourceMessage,
    rich: { format: 'markdown', body: '![](tg://photo?id=old)', attachments: { old: reused(existing) } } }
  assert.deepEqual(await methods.sendRichFromMessage(data), result)
  assert.deepEqual(sent, [123n])
})

test('rich reuse rejects wrong-topic, wrong-kind, and missing source attachments before writing', async () => {
  const existing = rawMessage(sourceMessage, [photo(123n, 1)])
  let found
  const client = { getMessages: async () => [found], sendRichMessage: failIfCalled }
  const methods = createMediaSendMethods(client, {
    ...createMessageMethods(client),
    prepareSend: async () => ({ ok: true }),
    formatButtons: inlineButtons,
    randomId: () => 'stable'
  })
  const data = { chatId: destination.chatId, sourceMessage,
    rich: { format: 'html', body: '<img src="tg://photo?id=old">', attachments: { old: reused(existing) } } }
  for (const [raw, source, type, expected] of [
    [existing, { ...sourceMessage, topicId: undefined }, 'photo', 'message_unavailable'],
    [existing, { ...sourceMessage, topicId: 43 }, 'photo', 'message_unavailable'],
    [existing, sourceMessage, 'document', 'media_unavailable'],
    [rawMessage(sourceMessage, [photo(321n, 1)]), sourceMessage, 'photo', 'media_unavailable']
  ]) {
    found = { raw }
    const rich = { ...data.rich, attachments: { old: { ...data.rich.attachments.old, type } } }
    assert.deepEqual(await methods.sendRichFromMessage({ ...data, sourceMessage: source, rich }), fail(expected))
  }
  assert.deepEqual(await methods.sendRich(data), fail('invalid_input'))
})

test('a rich send preserves a delegated document name and derives retries from file bytes', async () => {
  const stagingRoot = await mkdtemp(join(tmpdir(), 'telegram-rich-document-'))
  const ids = []
  let contents = bytes
  const inputDocument = { _: 'inputDocument', id: 100n, accessHash: 456n, fileReference: Uint8Array.of(9) }
  const rpcPeer = { _: 'inputPeerChannel', channelId }
  const client = {
    resolvePeer: async () => rpcPeer,
    async _normalizeInputMedia(input, { uploadPeer }, upload) {
      assert.equal(uploadPeer, rpcPeer)
      assert.equal(upload, true)
      assert.equal(input.type, 'document')
      assert.equal(input.fileName, 'report.pdf')
      assert.equal(input.fileMime, 'application/pdf')
      assert.deepEqual(await input.file.toArray().then(Buffer.concat), contents)
      return { _: 'inputMediaDocument', id: inputDocument }
    },
    async sendRichMessage(_, { content, randomId }) {
      assert.equal(content.content, '<tg-document src="tg://document?id=report"></tg-document>')
      assert.deepEqual(content.attachments.report, inputDocument)
      ids.push(randomId.toString())
      return {}
    }
  }
  const methods = createMediaSendMethods(client, {
    ...createMessageMethods(client, undefined, { botId: 'bot' }),
    prepareSend: async () => ({ ok: true, chat: Number(destination.chatId), topicId: 31 }),
    completeSend: async () => result,
    formatButtons: inlineButtons,
    stagingRoot,
    readDelegated: () => Readable.from([contents])
  })
  const call = { callId: 'attempt-1', appId: 'telegram-app', callerId: 'caller', files: { read: () => assert.fail('readDelegated replaces the lease read') } }
  const data = { chatId: destination.chatId, idempotencyKey: 'same', rich: {
    format: 'html', body: '<tg-document src="tg://document?id=report"></tg-document>',
    attachments: { report: { type: 'document', source: { type: 'file', path: '/tmp/report' },
      fileName: 'report.pdf', mimeType: 'application/pdf' } }
  } }
  try {
    assert.deepEqual(await methods.sendRich(data, call), result)
    assert.deepEqual(await methods.sendRich(data, { ...call, callId: 'attempt-2' }), result)
    contents = Buffer.from('new bytes')
    assert.deepEqual(await methods.sendRich(data, { ...call, callId: 'attempt-3' }), result)
    assert.equal(ids.length, 3)
    assert.equal(ids[0], ids[1])
    assert.notEqual(ids[0], ids[2])
    assert.deepEqual(await readdir(stagingRoot), [])
  } finally {
    await rm(stagingRoot, { recursive: true, force: true })
  }
})

test('an explicit rich edit can use both the source and its own attachment', async () => {
  const original = rawMessage(destination, [photo(123n, 1)])
  const source = rawMessage(sourceMessage, [photo(321n, 2)])
  const client = {
    async getMessages(chat, [id]) {
      const raw = chat === Number(destination.chatId) && id === destination.messageId ? original : source
      return [{ raw }]
    },
    async editMessage({ richMessage: input }) {
      assert.equal(input.attachments.old.id, 123n)
      assert.equal(input.attachments.new.id, 321n)
      return { raw: original }
    }
  }
  const methods = createMediaSendMethods(client, {
    ...createMessageMethods(client),
    completeEdit: async () => result,
    formatButtons: inlineButtons
  })
  const rich = { format: 'html', body: html, attachments: { old: reused(original, 'target'), new: reused(source) } }
  assert.deepEqual(await methods.editRichFromMessage({ ...destination, rich, sourceMessage }), result)
  assert.deepEqual(await methods.editRich({ ...destination, rich }), fail('invalid_input'))
})

test('a rich message accepts video, animation, audio and voice attachments from files, URLs and file IDs', async () => {
  const stagingRoot = await mkdtemp(join(tmpdir(), 'telegram-rich-video-'))
  const normalized = []
  const inputDocument = { _: 'inputDocument', id: 100n, accessHash: 456n, fileReference: Uint8Array.of(9) }
  const videoFileId = new RawDocument({ _: 'document', id: Long.fromInt(33), accessHash: Long.fromInt(44),
    fileReference: Uint8Array.of(3), date: 1, mimeType: 'audio/ogg', size: Long.fromInt(5), dcId: 2,
    attributes: [{ _: 'documentAttributeAudio', voice: true, duration: 1 }] }).fileId
  let sentContent
  const client = {
    resolvePeer: async () => ({ _: 'inputPeerChannel', channelId }),
    async _normalizeInputMedia(input, _, upload) {
      assert.equal(upload, true)
      normalized.push({ type: input.type, file: typeof input.file === 'string' ? input.file : 'stream' })
      return { _: 'inputMediaDocument', id: inputDocument }
    },
    async sendRichMessage(_, { content }) { sentContent = content; return {} }
  }
  const methods = createMediaSendMethods(client, {
    ...createMessageMethods(client, undefined, { botId: 'bot' }),
    prepareSend: async () => ({ ok: true, chat: Number(destination.chatId), topicId: 31 }),
    completeSend: async () => result,
    formatButtons: inlineButtons,
    stagingRoot,
    readDelegated: () => Readable.from([bytes])
  })
  const call = { callId: 'c', appId: 'app', callerId: 'caller', files: { read: () => {} } }
  try {
    assert.deepEqual(await methods.sendRich({ chatId: destination.chatId, rich: {
      format: 'html', body: '<video src="tg://video?id=clip"></video><audio src="tg://audio?id=song"></audio>' +
        '<video src="tg://video?id=gif"></video><audio src="tg://audio?id=note"></audio>',
      attachments: {
        clip: { type: 'video', source: { type: 'file', path: '/tmp/clip.mp4' } },
        song: { type: 'audio', source: { type: 'url', url: 'https://example.com/song.mp3' } },
        gif: { type: 'animation', source: { type: 'url', url: 'https://example.com/a.gif' } },
        note: { type: 'voice', source: { type: 'fileId', fileId: videoFileId } }
      } } }, call), result)
    assert.deepEqual(normalized, [
      { type: 'video', file: 'stream' },
      { type: 'audio', file: 'https://example.com/song.mp3' },
      { type: 'video', file: 'https://example.com/a.gif' }
    ])
    assert.deepEqual(Object.keys(sentContent.attachments).sort(), ['clip', 'gif', 'note', 'song'])
    assert.equal(sentContent.attachments.note._, 'inputDocument')
    assert.deepEqual(await readdir(stagingRoot), [])
  } finally {
    await rm(stagingRoot, { recursive: true, force: true })
  }
})

test('a rich attachment reused from a message accepts an audio document and still requires a photo for photo', async () => {
  const doc = { _: 'document', id: 77n, accessHash: 5n, fileReference: Uint8Array.of(1), date: 1760000000, dcId: 2,
    mimeType: 'audio/mpeg', size: 10, attributes: [{ _: 'documentAttributeAudio', duration: 3 }] }
  const existing = { ...rawMessage(sourceMessage, []), richMessage: { _: 'richMessage', blocks: [], photos: [], documents: [doc] } }
  let content
  const client = { getMessages: async () => [{ raw: existing }], sendRichMessage: async (_, params) => { content = params.content; return {} } }
  const methods = createMediaSendMethods(client, {
    ...createMessageMethods(client),
    prepareSend: async () => ({ ok: true, chat: Number(destination.chatId) }),
    completeSend: async () => result,
    formatButtons: inlineButtons,
    randomId: () => 'stable'
  })
  const id = describeAttachments({ raw: existing })[0].attachmentId
  const data = type => ({ chatId: destination.chatId, sourceMessage, rich: { format: 'html', body: '<audio src="tg://audio?id=a"></audio>',
    attachments: { a: { type, source: { type: 'message', attachmentId: id } } } } })
  assert.deepEqual(await methods.sendRichFromMessage(data('audio')), result)
  assert.equal(content.attachments.a._, 'inputDocument')
  assert.deepEqual(await methods.sendRichFromMessage(data('photo')), fail('media_unavailable'))
})
