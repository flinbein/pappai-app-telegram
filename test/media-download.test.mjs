import assert from 'node:assert/strict'
import { readFile, stat } from 'node:fs/promises'
import { PassThrough, Writable } from 'node:stream'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { MemoryStorage, TelegramClient } from '@mtcute/node'
import { createMediaMethods, describeAttachments, runDownloadStream } from '../src/media-download.mjs'
import { createMessageMethods } from '../src/messages.mjs'

const address = { chatId: '-1000000000642', messageId: 501, topicId: 42 }
const bytes = Buffer.from([0x00, 0x80, 0xff])

function document(id = 123n, reference = 1, size = bytes.length) {
  return {
    _: 'document', id, accessHash: 456n, fileReference: Uint8Array.of(reference), date: 1760000000,
    mimeType: 'application/octet-stream', size, dcId: 2,
    attributes: [{ _: 'documentAttributeFilename', fileName: 'payload.bin' }]
  }
}

function message(file = document()) {
  return { raw: { _: 'message', id: 501, media: { _: 'messageMediaDocument', document: file } } }
}

function collect() {
  const chunks = []
  const output = new Writable({ write(chunk, _, callback) { chunks.push(chunk); callback() } })
  return { output, value: () => Buffer.concat(chunks) }
}

test('download completes the private staged file before delegating the copy', async () => {
  let stagedPath
  const methods = createMediaMethods({
    async downloadChunk({ location, dcId, offset, limit }) {
      assert.equal(location.location.id, 123n)
      assert.equal(dcId, 2)
      assert.equal(offset, 0)
      assert.ok(limit >= bytes.length)
      return bytes
    }
  }, async (input, messageId) => {
    assert.equal(input.chatId, address.chatId)
    assert.equal(input.topicId, address.topicId)
    assert.equal(messageId, 501)
    return message()
  })
  const result = await methods.download({ ...address, destinationPath: '/private/payload.bin' }, {
    callId: 'call-1',
    async copyFile({ callId, from, to }) {
      stagedPath = from.self
      assert.equal(callId, 'call-1')
      assert.deepEqual(to, { caller: '/private/payload.bin' })
      assert.deepEqual(await readFile(stagedPath), bytes)
      return { bytesCopied: 3 }
    }
  })
  assert.deepEqual(result, { ok: true, bytesWritten: 3 })
  await assert.rejects(stat(stagedPath), { code: 'ENOENT' })
})

test('file errors leave a domain error and clean up the staging file', async () => {
  let stagedPath
  const methods = createMediaMethods({ async downloadChunk() { return bytes } }, async () => message())
  const result = await methods.download({ ...address, destinationPath: '/private/payload.bin' }, {
    callId: 'call-1',
    async copyFile({ from }) {
      stagedPath = from.self
      throw new Error('Permission denied')
    }
  })
  assert.deepEqual(result, { ok: false, code: 'file_write_failed' })
  await assert.rejects(stat(stagedPath), { code: 'ENOENT' })
})

test('download refreshes an expired reference without copying partial staged bytes', async () => {
  const firstChunk = Buffer.alloc(512 * 1024, 97)
  let lookups = 0
  const methods = createMediaMethods({
    async downloadChunk({ location, offset }) {
      if (offset === 0) return firstChunk
      if (location.location.fileReference[0] === 1) throw { text: 'FILE_REFERENCE_%d_EXPIRED' }
      return bytes
    }
  }, async () => message(document(123n, ++lookups, firstChunk.length + bytes.length)))
  const result = await methods.download({ ...address, destinationPath: '/private/payload.bin' }, {
    callId: 'call-1',
    async copyFile({ from }) {
      const actual = await readFile(from.self)
      assert.deepEqual(actual, Buffer.concat([firstChunk, bytes]))
      return { bytesCopied: actual.length }
    }
  })
  assert.equal(lookups, 2)
  assert.deepEqual(result, { ok: true, bytesWritten: firstChunk.length + bytes.length })
})

test('stream repeats an expired reference only after verifying the same attachment', async () => {
  for (const replacement of [false, true]) {
    let reads = 0
    const captures = collect()
    const methods = createMediaMethods({
      async downloadChunk({ location }) {
        if (location.location.fileReference[0] === 1) throw { text: 'FILE_REFERENCE_EXPIRED' }
        return bytes
      }
    }, async () => message(++reads === 1 ? document() : document(replacement ? 124n : 123n, 2)))
    assert.deepEqual(await methods.stream(address, captures), replacement ?
      { ok: false, code: 'media_unavailable' } : { ok: true })
    assert.equal(reads, 2)
    assert.deepEqual(captures.value(), replacement ? Buffer.alloc(0) : bytes)
  }
})

test('stream ends with failure on expiry after the first chunk', async () => {
  let reads = 0
  const captures = collect()
  const file = Buffer.alloc(1024 * 1024, 97)
  const methods = createMediaMethods({
    async downloadChunk({ offset, limit }) {
      if (offset > 0) throw { text: 'FILE_REFERENCE_EXPIRED' }
      return file.subarray(0, limit)
    }
  }, async () => {
    reads++
    return message(document(123n, 1, file.length + 1))
  })
  assert.deepEqual(await methods.stream(address, captures), { ok: false, code: 'media_unavailable' })
  assert.equal(reads, 1)
  assert.ok(captures.value().length > 0)
  assert.deepEqual(captures.value(), file.subarray(0, captures.value().length))
})

test('wrong or unavailable message produces no Telegram file request', async () => {
  const methods = createMediaMethods({
    async downloadChunk() { assert.fail('Unexpected Telegram file request') }
  }, async () => undefined)
  const captures = collect()
  assert.deepEqual(await methods.stream(address, captures), { ok: false, code: 'message_unavailable' })
  assert.equal(captures.value().length, 0)
})

test('cancellation during the lookup prevents any later Telegram file request', async () => {
  const started = Promise.withResolvers()
  const lookup = Promise.withResolvers()
  let requested = false
  const signal = new AbortController()
  const methods = createMediaMethods({
    async downloadChunk() { requested = true; return bytes }
  }, () => {
    started.resolve()
    return lookup.promise
  })
  const captures = collect()
  const result = methods.stream(address, { output: captures.output, signal: signal.signal })
  await started.promise
  signal.abort()
  assert.deepEqual(await result, { ok: false, code: 'cancelled' })
  lookup.resolve(message())
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(requested, false)
  assert.equal(captures.value().length, 0)
})

test('pinned mtcute downloads a photo only after the actual address lookup verifies its topic', async () => {
  const client = new TelegramClient({ apiId: 123, apiHash: '', storage: new MemoryStorage() })
  const base = client._client
  const photo = {
    _: 'photo', id: 126n, accessHash: 456n, fileReference: Uint8Array.of(7),
    date: 1760000000, dcId: 2, sizes: [{ _: 'photoSize', type: 'x', w: 200, h: 100, size: 3 }]
  }
  const raw = {
    _: 'message', id: 501, peerId: { _: 'peerChannel', channelId: 642 }, date: 1760000000, message: '',
    media: { _: 'messageMediaPhoto', photo },
    replyTo: { _: 'messageReplyHeader', replyToTopId: 42, replyToMsgId: 40, forumTopic: true }
  }
  const calls = []
  await client.prepare()
  try {
    base.storage.peers.getById = async id => ({
      _: 'inputPeerChannel', channelId: Math.abs(id) - 1000000000000
    })
    base.call = async (request, options) => {
      calls.push(request._)
      if (request._ === 'channels.getMessages') {
        return { _: 'messages.channelMessages', messages: [raw], users: [],
          chats: [{ _: 'channel', id: 642, megagroup: true, forum: true, title: 'Test' }] }
      }
      assert.equal(request._, 'upload.getFile')
      assert.deepEqual(request.location, {
        _: 'inputPhotoFileLocation', id: 126n, accessHash: 456n, fileReference: Uint8Array.of(7), thumbSize: 'x'
      })
      assert.equal(options.dcId, 2)
      assert.equal(options.abortSignal.aborted, false)
      return { _: 'upload.file', bytes }
    }

    const messages = createMessageMethods(client, () => {}, { describeAttachments })
    const methods = createMediaMethods(client, messages.find)
    const rejected = collect()
    assert.deepEqual(await methods.stream({ ...address, topicId: 43 }, rejected), {
      ok: false, code: 'message_unavailable'
    })
    assert.deepEqual(await methods.stream({ ...address, chatId: '-1000000000643' }, rejected), {
      ok: false, code: 'message_unavailable'
    })
    assert.equal(rejected.value().length, 0)
    assert.deepEqual(calls, ['channels.getMessages', 'channels.getMessages'])

    const details = await messages.get(address)
    const [attachment] = details.message.attachments
    assert.deepEqual(attachment, { attachmentId: attachment.attachmentId, type: 'photo',
      sizeBytes: 3, mimeType: 'image/jpeg', width: 200, height: 100 })
    const captures = collect()
    assert.deepEqual(await methods.stream({ ...address, attachmentId: attachment.attachmentId }, captures), { ok: true })
    assert.deepEqual(captures.value(), bytes)
    assert.deepEqual(calls, ['channels.getMessages', 'channels.getMessages', 'channels.getMessages',
      'channels.getMessages', 'upload.getFile'])
  } finally { await client.destroy() }
})

test('rich message attachments require an explicit selector and hide Telegram references', async () => {
  const rich = {
    raw: { _: 'message', id: 501, richMessage: { _: 'richMessage', photos: [], blocks: [],
      documents: [document(), document(124n)] } }
  }
  const attachments = describeAttachments(rich)
  assert.equal(attachments.length, 2)
  assert.notEqual(attachments[0].attachmentId, attachments[1].attachmentId)
  assert.deepEqual(attachments[0], {
    attachmentId: attachments[0].attachmentId, type: 'document', sizeBytes: 3,
    mimeType: 'application/octet-stream', fileName: 'payload.bin'
  })
  const captures = collect()
  const methods = createMediaMethods({
    async downloadChunk({ location }) {
      assert.equal(location.location.id, 124n)
      return bytes
    }
  }, async () => rich)
  assert.deepEqual(await methods.stream(address, captures), { ok: false, code: 'attachment_required' })
  assert.deepEqual(await methods.stream({ ...address, attachmentId: attachments[1].attachmentId }, captures), { ok: true })
  assert.deepEqual(captures.value(), bytes)
})

test('stream bridge completes only after closing the binary writer', async () => {
  const calls = []
  let forwarded
  const methods = { async stream(data, { output, signal }) {
    assert.deepEqual(data, address)
    assert.equal(signal.aborted, false)
    output.write(bytes)
    return { ok: true }
  } }
  await runDownloadStream('call-1', address, methods, (file, args) => {
    assert.equal(file, 'pappai')
    calls.push(args)
    const child = new EventEmitter()
    if (args[2] === 'stdout') {
      child.stdin = new PassThrough()
      child.stdin.once('data', chunk => { forwarded = chunk })
      child.stdin.once('finish', () => child.emit('close', 0))
    } else if (args[2] === 'term') {
      child.kill = () => child.emit('close', 0)
    } else {
      assert.deepEqual(forwarded, bytes)
      setImmediate(() => child.emit('close', 0))
    }
    return child
  })
  assert.deepEqual(calls, [
    ['response', 'call-1', 'stdout'], ['response', 'call-1', 'term', '--watch'], ['response', 'call-1', 'exit', '0']
  ])
})

test('stream cancellation interrupts a Telegram request that has not emitted bytes', async () => {
  const started = Promise.withResolvers()
  let downloadSignal
  const methods = createMediaMethods({
    async downloadChunk({ abortSignal }) {
      downloadSignal = abortSignal
      started.resolve()
      return new Promise((resolve, reject) => {
        abortSignal.addEventListener('abort', () => reject(abortSignal.reason), { once: true })
      })
    }
  }, async () => message())
  let watcher
  let exitCode
  const completed = runDownloadStream('call-1', address, methods, (_, args) => {
    const child = new EventEmitter()
    if (args[2] === 'stdout') {
      child.stdin = new PassThrough()
      child.stdin.once('finish', () => child.emit('close', 0))
    } else if (args[2] === 'term') {
      watcher = child
      child.kill = () => child.emit('close', 0)
    } else {
      exitCode = args[3]
      setImmediate(() => child.emit('close', 0))
    }
    return child
  })
  await started.promise
  assert.ok(watcher)
  watcher.emit('close', 0)
  await completed
  assert.equal(downloadSignal.aborted, true)
  assert.equal(exitCode, '1')
})
