import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { get as httpGet } from 'node:http'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import { createInterface } from 'node:readline'
import { Readable, Transform } from 'node:stream'
import { finished, pipeline } from 'node:stream/promises'
import { Message, PeersIndex, inputTextToTl } from '@mtcute/node'
import { readBounded } from './bootstrap.mjs'

export const messageStreamLimit = 256 * 1024
export const mediaUploadLimit = 256 * 1024 * 1024
const fail = code => ({ ok: false, code })
const has = (value, key) => Object.hasOwn(value, key)
const only = (value, keys) => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).every(key => keys.includes(key))
const shortText = value => typeof value === 'string' && value.length > 0 && value.length <= 255 && !value.includes('\0')
const positiveInt = value => Number.isInteger(value) && value > 0 && value <= 0x7fffffff
const flag = value => typeof value === 'boolean'
const duration = value => Number.isFinite(value) && value >= 0 && value <= 0x7fffffff
const audioDuration = value => Number.isInteger(value) && duration(value)
const videoFields = { width: positiveInt, height: positiveInt, duration, supportsStreaming: flag, spoiler: flag }
const mediaFields = {
  photo: { spoiler: flag },
  document: {},
  audio: { duration: audioDuration, performer: shortText, title: shortText },
  voice: {
    duration: audioDuration,
    waveform: value => Array.isArray(value) && value.length > 0 && value.length <= 100 &&
      value.every(item => Number.isInteger(item) && item >= 0 && item <= 31)
  },
  video: videoFields,
  animation: videoFields,
  videoNote: { width: positiveInt, height: positiveInt, duration },
  sticker: { isAnimated: flag, alt: shortText }
}

function parseMedia(value, formatText) {
  const { type, source, caption, fileName, mimeType, ...fields } = value ?? {}
  if (!Object.hasOwn(mediaFields, type) || !only(fields, Object.keys(mediaFields[type])) ||
      !only(source, ['type', 'path']) || source.type !== 'file' || typeof source.path !== 'string' ||
      !source.path.startsWith('/') || source.path === '/' || source.path.endsWith('/') ||
      posix.normalize(source.path) !== source.path || source.path.includes('\0')) throw Error('Invalid media source')
  for (const [field, fieldValue] of Object.entries(fields)) {
    if (!mediaFields[type][field](fieldValue)) throw Error('Invalid media parameter')
  }
  const name = fileName ?? posix.basename(source.path)
  if (!shortText(name) || /[/\\]/.test(name) || name === '.' || name === '..' ||
      (mimeType !== undefined && (!shortText(mimeType) || !/^[\w.+-]+\/[\w.+-]+$/.test(mimeType)))) {
    throw Error('Invalid media metadata')
  }
  if (caption !== undefined && (!only(caption, ['text', 'entities']) ||
      typeof caption.text !== 'string' || [...caption.text].length > 1024)) throw Error('Invalid caption')
  const formattedCaption = caption === undefined ? undefined : formatText(caption.text, caption.entities)
  return {
    path: source.path,
    publicType: type,
    media: {
      type: ['animation', 'videoNote'].includes(type) ? 'video' : type,
      ...fields,
      ...(type === 'animation' && { isAnimated: true }),
      ...(type === 'videoNote' && { isRound: true }),
      fileName: name,
      ...(mimeType !== undefined && { fileMime: mimeType }),
      ...(formattedCaption !== undefined && { caption: formattedCaption })
    }
  }
}

function readCallerFile(handle, signal) {
  if (typeof handle !== 'string' || !/^[0-9a-f-]{36}$/i.test(handle)) throw Error('Invalid file handle')
  return new Promise((resolve, reject) => {
    const request = httpGet({
      socketPath: process.env.PAPPAI_FILES_SOCKET || '/run/pappai/files',
      path: '/' + handle,
      signal
    }, response => {
      if (response.statusCode === 200) resolve(response)
      else {
        response.destroy()
        reject(Error('Delegated file read failed'))
      }
    })
    request.once('error', reject)
  })
}

async function stageFile(file, target, context, readDelegated, limit, signal) {
  signal.throwIfAborted()
  const { handle } = await context.request('files.open', { callId: context.callId, path: file.path, mode: 'read' })
  signal.throwIfAborted()
  const response = await readDelegated(handle, signal)
  let fileSize = 0
  const hash = createHash('sha256')
  const inspect = new Transform({
    transform(chunk, _, callback) {
      fileSize += chunk.length
      if (fileSize > limit) return callback(Error('Media exceeds the upload limit'))
      hash.update(chunk)
      callback(null, chunk)
    }
  })
  await pipeline(response, inspect, createWriteStream(target, { flags: 'wx', mode: 0o600 }), { signal })
  if (!fileSize) throw Error('Media is empty')
  // mtcute uses a filesystem stream's basename in place of its explicit filename.
  const contents = Readable.from((async function* () { yield* createReadStream(target) })(), { objectMode: false })
  return { input: { ...file.media, file: contents, fileSize }, contentHash: hash.digest('hex') }
}

function richContent(value) {
  if (!only(value, ['format', 'body']) || !['markdown', 'html'].includes(value.format) ||
      typeof value.body !== 'string' || !value.body.trim() || Buffer.byteLength(value.body) > messageStreamLimit) {
    throw Error('Invalid rich content')
  }
  return { type: value.format, content: value.body }
}

function deadline(context, milliseconds) {
  const timeout = AbortSignal.timeout(milliseconds)
  return context?.signal ? AbortSignal.any([context.signal, timeout]) : timeout
}

export function createMediaSendMethods(client, {
  prepareSend, completeSend, prepareEdit, completeEdit, formatText, formatButtons,
  randomId, publish, telegramFailure = (_, code) => fail(code),
  stagingRoot = join(tmpdir(), 'pappai-telegram-media'), readDelegated = readCallerFile
}) {
  async function sendFiles(data, context, album) {
    let files, replyMarkup
    try {
      if (album) {
        if (!Array.isArray(data?.items) || data.items.length < 2 || data.items.length > 10 || data.buttons !== undefined) {
          return fail('invalid_input')
        }
        files = data.items.map(item => parseMedia(item, formatText))
        const group = type => ['photo', 'video'].includes(type) ? 'visual' : type
        const category = group(files[0].publicType)
        if (!['visual', 'document', 'audio'].includes(category) ||
            !files.every(file => group(file.publicType) === category)) return fail('invalid_input')
      } else {
        files = [parseMedia(data?.media, formatText)]
        replyMarkup = formatButtons(data.buttons)
      }
    } catch {
      return fail('invalid_input')
    }
    const prepared = await prepareSend(data)
    if (!prepared.ok) return prepared
    if (typeof context?.request !== 'function' || typeof context?.callId !== 'string') return fail('file_read_failed')
    const signal = deadline(context, 120_000)
    let directory
    const staged = []
    try {
      try {
        await mkdir(stagingRoot, { recursive: true, mode: 0o700 })
        directory = await mkdtemp(join(stagingRoot, 'send-'))
        let remaining = mediaUploadLimit
        for (const file of files) {
          const item = await stageFile(file, join(directory, String(staged.length)), context, readDelegated, remaining, signal)
          staged.push(item)
          remaining -= item.input.fileSize
        }
      } catch {
        return fail('file_read_failed')
      }
      let randomIds
      try {
        const address = { ...data, topicId: prepared.topicId }
        if (album) {
          const payload = staged.map(({ contentHash }, i) => ({ contentHash, ...files[i].media }))
          randomIds = staged.map((_, index) => randomId('sendAlbum', address, context, { items: payload, index }))
        } else {
          randomIds = [randomId('sendMedia', address, context, {
            contentHash: staged[0].contentHash, ...files[0].media, replyMarkup
          })]
        }
      } catch {
        return fail('invalid_input')
      }
      try {
        signal.throwIfAborted()
        if (album) {
          const messages = await sendAlbum(client, prepared, staged, randomIds, signal)
          if (messages.length !== staged.length) return fail('outcome_unknown')
          const verified = []
          const results = await Promise.all(messages.map((message, index) =>
            completeSend(data, message, prepared.topicId, confirmed => { verified[index] = confirmed })))
          if (results.some((result, index) => !result.ok || !verified[index])) return fail('outcome_unknown')
          for (const message of verified) publish(message, 'pappai')
          return { ok: true, messages: results.map(result => result.message) }
        }
        const message = await client.sendMedia(prepared.chat, staged[0].input, {
          ...prepared.options, replyMarkup, randomId: randomIds[0], abortSignal: signal
        })
        return await completeSend(data, message, prepared.topicId)
      } catch (error) {
        return telegramFailure(error, 'outcome_unknown')
      }
    } finally {
      await Promise.all(staged.map(({ input: { file } }) => {
        const closed = finished(file, { cleanup: true }).catch(() => {})
        file.destroy()
        return closed
      }))
      if (directory) await rm(directory, { recursive: true, force: true }).catch(() => {})
    }
  }

  return {
    sendMedia: (data, context) => sendFiles(data, context, false),
    sendAlbum: (data, context) => sendFiles(data, context, true),
    async sendRich(data, context) {
      let content, replyMarkup, id
      try {
        content = richContent(data?.rich)
        replyMarkup = formatButtons(data.buttons)
      } catch {
        return fail('invalid_input')
      }
      const prepared = await prepareSend(data)
      if (!prepared.ok) return prepared
      try {
        id = randomId('sendRich', { ...data, topicId: prepared.topicId }, context, { content, replyMarkup })
      } catch {
        return fail('invalid_input')
      }
      try {
        const signal = deadline(context, 20_000)
        signal.throwIfAborted()
        const message = await client.sendRichMessage(prepared.chat, {
          ...prepared.options, content, replyMarkup, randomId: id, abortSignal: signal
        })
        return await completeSend(data, message, prepared.topicId)
      } catch (error) {
        return telegramFailure(error, 'outcome_unknown')
      }
    },
    async editRich(data, context) {
      let richMessage, replyMarkup
      try {
        richMessage = richContent(data?.rich)
        replyMarkup = formatButtons(data.buttons, true)
      } catch {
        return fail('invalid_input')
      }
      const prepared = await prepareEdit(data)
      if (!prepared.ok) return prepared
      if (!prepared.found.raw.richMessage) return fail('message_unavailable')
      try {
        context?.signal?.throwIfAborted()
        const message = await client.editMessage({
          chatId: prepared.chat, message: data.messageId, richMessage,
          replyMarkup: data.buttons === undefined ? prepared.found.raw.replyMarkup : replyMarkup
        })
        return await completeEdit(data, message, prepared.topicId)
      } catch (error) {
        if (error?.text === 'MESSAGE_NOT_MODIFIED') return completeEdit(data, prepared.found, prepared.topicId)
        return telegramFailure(error, 'outcome_unknown')
      }
    }
  }
}

async function sendAlbum(client, prepared, staged, ids, signal) {
  const peer = await client.resolvePeer(prepared.chat)
  const multiMedia = []
  for (const [index, { input }] of staged.entries()) {
    const media = await client._normalizeInputMedia(input, { uploadPeer: peer, abortSignal: signal }, true)
    const caption = input.caption === undefined ? undefined : inputTextToTl(input.caption)
    multiMedia.push({ _: 'inputSingleMedia', media, randomId: ids[index],
      message: caption?.text ?? '', entities: caption?.entities })
  }
  const { replyTo, threadId } = prepared.options
  signal.throwIfAborted()
  const result = await client.call({
    _: 'messages.sendMultiMedia', peer, multiMedia,
    ...(replyTo !== undefined && { replyTo: { _: 'inputReplyToMessage', replyToMsgId: replyTo, topMsgId: threadId } })
  }, { abortSignal: signal })
  client.handleClientUpdate(result, true)
  if (!Array.isArray(result.updates)) return []
  const mappings = new Map(result.updates.filter(update => update._ === 'updateMessageID')
    .map(update => [update.randomId.toString(), update.id]))
  const messageIds = ids.map(id => mappings.get(id.toString()))
  if (messageIds.includes(undefined) || new Set(messageIds).size !== ids.length) return []
  const raw = new Map(result.updates.filter(update => ['updateNewMessage', 'updateNewChannelMessage'].includes(update._))
    .map(({ message }) => [message.id, message]))
  const peers = PeersIndex.from(result)
  return messageIds.flatMap(id => {
    const message = raw.get(id)
    return message ? [new Message(message, peers)] : []
  })
}

const streamOperations = {
  'telegram.message.sendStream': { method: 'send', rich: false },
  'telegram.message.editStream': { method: 'edit', rich: false },
  'telegram.message.sendRichStream': { method: 'sendRich', rich: true },
  'telegram.message.editRichStream': { method: 'editRich', rich: true }
}

function runResponse(spawnChild, callId, args, stdio, signal) {
  const child = spawnChild('pappai', ['response', callId, ...args], { stdio, signal })
  const complete = new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', code => code === 0 ? resolve() : reject(Error('pappai response failed')))
  })
  // The process may exit before its caller finishes reading the byte stream.
  complete.catch(() => {})
  return { child, complete }
}

function watchCall(spawnChild, callId, controller) {
  const { child, complete } = runResponse(spawnChild, callId, ['term', '--watch'], ['ignore', 'pipe', 'ignore'])
  const lines = createInterface({ input: child.stdout })
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('Stream call check timed out')), 10_000)
    const complete = (callback, value) => { clearTimeout(timer); callback(value) }
    lines.once('line', line => complete(resolve, line))
    lines.once('close', () => complete(reject, Error('Stream call closed')))
  })
  const ended = () => controller.abort()
  void complete.then(ended, ended)
  return { ready, close: () => { lines.close(); child.kill() } }
}

export async function runMessageStream({ method, data, ...context }, methods, spawnChild = spawn) {
  const operation = Object.hasOwn(streamOperations, method) ? streamOperations[method] : undefined
  if (!operation || typeof context.callId !== 'string' || !context.callId || context.callId.startsWith('-')) return
  const callId = context.callId
  const active = new AbortController()
  const signal = context.signal ? AbortSignal.any([context.signal, active.signal]) : active.signal
  let watcher
  let result
  try {
    if (typeof methods?.[operation.method] !== 'function') {
      return await runResponse(spawnChild, callId, ['return', JSON.stringify(fail('not_ready'))],
        'ignore', AbortSignal.timeout(10_000)).complete
    }
    const input = runResponse(spawnChild, callId, ['stdin'], ['ignore', 'pipe', 'ignore'], deadline(context, 30_000))
    let body
    try {
      const [bytes] = await Promise.all([readBounded(input.child.stdout, messageStreamLimit), input.complete])
      body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
      const bodyKeys = operation.rich ? ['rich', 'buttons'] : ['text', 'entities', 'buttons']
      if (!only(body, bodyKeys) || !has(body, operation.rich ? 'rich' : 'text')) throw Error('Invalid stream body')
    } catch {
      input.child.kill()
      result = fail('invalid_input')
    }
    if (!result) {
      watcher = watchCall(spawnChild, callId, active)
      await watcher.ready
      signal.throwIfAborted()
      try {
        result = await methods[operation.method]({ ...data, ...body }, { ...context, signal })
      } catch {
        result = fail('outcome_unknown')
      }
    }
    signal.throwIfAborted()
    const output = runResponse(spawnChild, callId, ['stdout'], ['pipe', 'ignore', 'ignore'], deadline({ signal }, 10_000))
    output.child.stdin.on('error', () => {})
    output.child.stdin.end(JSON.stringify(result) + '\n')
    await output.complete
    await runResponse(spawnChild, callId, ['exit', result.ok ? '0' : '1'], 'ignore', AbortSignal.timeout(10_000)).complete
  } catch {
    await runResponse(spawnChild, callId, ['exit', '1'], 'ignore', AbortSignal.timeout(10_000)).complete.catch(() => {})
  } finally {
    watcher?.close()
  }
}
