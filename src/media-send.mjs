import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { finished, pipeline } from 'node:stream/promises'
import { Message, PeersIndex, inputTextToTl } from '@mtcute/node'
import { fileIdToInputDocument, fileIdToInputPhoto } from '@mtcute/core/utils.js'
import { readBounded } from './bootstrap.mjs'
import { isExpiredFileReference, reusableAttachments } from './media-download.mjs'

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

const httpsUrl = value => typeof value === 'string' && value.length <= 2048 && /^https:\/\/[^\s/]+(?:\/\S*)?$/.test(value)
const filePath = value => typeof value === 'string' && value.startsWith('/') && value !== '/' && !value.endsWith('/') &&
  posix.normalize(value) === value && !value.includes('\0')

// A media source: a caller file lent for the call, an HTTPS URL that Telegram downloads, or a Bot API file_id.
function parseSource(source, type) {
  if (only(source, ['type', 'path']) && source.type === 'file' && filePath(source.path)) return { kind: 'file', path: source.path }
  if (only(source, ['type', 'url']) && source.type === 'url' && httpsUrl(source.url)) return { kind: 'url', remote: source.url }
  if (only(source, ['type', 'fileId']) && source.type === 'fileId' && typeof source.fileId === 'string' &&
      source.fileId.length > 0 && source.fileId.length <= 256) {
    let inputId
    // A file_id of another kind, such as a photo for a video, throws here.
    try { inputId = type === 'photo' ? fileIdToInputPhoto(source.fileId) : fileIdToInputDocument(source.fileId) }
    catch { throw Error('Invalid file_id') }
    return { kind: 'fileId', remote: source.fileId, inputId }
  }
  throw Error('Invalid media source')
}

function parseMedia(value, formatText) {
  const { type, source, caption, fileName, mimeType, ...fields } = value ?? {}
  if (!Object.hasOwn(mediaFields, type) || !only(fields, Object.keys(mediaFields[type]))) throw Error('Invalid media source')
  const origin = parseSource(source, type)
  for (const [field, fieldValue] of Object.entries(fields)) {
    if (!mediaFields[type][field](fieldValue)) throw Error('Invalid media parameter')
  }
  const name = fileName ?? (origin.path === undefined ? undefined : posix.basename(origin.path))
  if ((name !== undefined && (!shortText(name) || /[/\\]/.test(name) || name === '.' || name === '..')) ||
      (mimeType !== undefined && (!shortText(mimeType) || !/^[\w.+-]+\/[\w.+-]+$/.test(mimeType)))) {
    throw Error('Invalid media metadata')
  }
  if (caption !== undefined && (!only(caption, ['text', 'entities']) ||
      typeof caption.text !== 'string' || [...caption.text].length > 1024)) throw Error('Invalid caption')
  const formattedCaption = caption === undefined ? undefined : formatText(caption.text, caption.entities)
  return {
    ...origin,
    publicType: type,
    media: {
      type: ['animation', 'videoNote'].includes(type) ? 'video' : type,
      ...fields,
      ...(type === 'animation' && { isAnimated: true }),
      ...(type === 'videoNote' && { isRound: true }),
      ...(name !== undefined && { fileName: name }),
      ...(origin.remote !== undefined && { file: origin.remote }),
      ...(mimeType !== undefined && { fileMime: mimeType }),
      ...(formattedCaption !== undefined && { caption: formattedCaption })
    }
  }
}

// The caller lends each file for the call (call.lent); the bot reads it through that lease.
function readCallerFile(context, path, signal) {
  return context.files.read(path, signal)
}

async function stageFile(file, target, context, readDelegated, limit, signal) {
  signal.throwIfAborted()
  const response = await readDelegated(context, file.path, signal)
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

const richTypes = ['photo', 'document', 'video', 'animation', 'audio', 'voice']
function richContent(value, sourceTypes) {
  if (!only(value, ['format', 'body', 'attachments']) || !['markdown', 'html'].includes(value.format) ||
      typeof value.body !== 'string' || !value.body.trim() || Buffer.byteLength(value.body) > messageStreamLimit) {
    throw Error('Invalid rich content')
  }
  const content = { type: value.format, content: value.body }
  if (value.attachments === undefined) return { content, bindings: [] }
  if (!value.attachments || typeof value.attachments !== 'object' || Array.isArray(value.attachments)) {
    throw Error('Invalid attachment bindings')
  }
  const entries = Object.entries(value.attachments)
  if (entries.length > 50) throw Error('Too many attachment bindings')
  const bindings = entries.map(([name, value]) => {
    if (!/^[\w-]{1,64}$/.test(name) || !only(value, ['type', 'source', 'fileName', 'mimeType']) ||
        !richTypes.includes(value.type) || !sourceTypes.includes(value.source?.type)) {
      throw Error('Invalid attachment binding')
    }
    if (['file', 'url', 'fileId'].includes(value.source.type)) return { name, file: parseMedia(value) }
    if (!only(value.source, ['type', 'attachmentId']) || value.fileName !== undefined || value.mimeType !== undefined ||
        typeof value.source.attachmentId !== 'string' || !/^[\w-]{43}$/.test(value.source.attachmentId)) {
      throw Error('Invalid attachment reference')
    }
    return { name, type: value.type, source: value.source }
  })
  return { content, bindings }
}

// A remote source needs no staging: Telegram fetches the URL or resolves the file_id, and retries hash the source.
function remoteItem(file) {
  return { input: { ...file.media }, contentHash: createHash('sha256').update(file.kind + ':' + file.remote).digest('hex'), remote: true }
}

async function removeStagedFiles(staged, directory) {
  await Promise.all(staged.filter(item => !item.remote).map(({ input: { file } }) => {
    const closed = finished(file, { cleanup: true }).catch(() => {})
    file.destroy()
    return closed
  }))
  if (directory) await rm(directory, { recursive: true, force: true }).catch(() => {})
}

function deadline(context, milliseconds) {
  const timeout = AbortSignal.timeout(milliseconds)
  return context?.signal ? AbortSignal.any([context.signal, timeout]) : timeout
}

export function createMediaSendMethods(client, {
  prepareSend, completeSend, prepareEdit, resolveMessage, completeEdit, formatText, formatButtons,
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
    const reads = files.some(file => file.kind === 'file')
    if (reads && typeof context?.files?.read !== 'function') return fail('file_read_failed')
    const signal = deadline(context, 120_000)
    let directory
    const staged = []
    try {
      try {
        if (reads) {
          await mkdir(stagingRoot, { recursive: true, mode: 0o700 })
          directory = await mkdtemp(join(stagingRoot, 'send-'))
        }
        let remaining = mediaUploadLimit
        for (const file of files) {
          if (file.kind !== 'file') {
            staged.push(remoteItem(file))
            continue
          }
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
      await removeStagedFiles(staged, directory)
    }
  }

  async function richReferences(references, target, sourceMessage) {
    let source = target
    if (sourceMessage) {
      source = await resolveMessage(sourceMessage)
      if (!source.ok) return source
      if (source.topicId !== sourceMessage.topicId) return fail('message_unavailable')
    }
    const selected = new Map()
    const available = new Map()
    for (const { name, type, source: binding } of references) {
      const { found } = binding.type === 'target' ? target : source
      if (!available.has(found)) {
        if (found.raw.noforwards || found.raw.media?.ttlSeconds !== undefined || found.chat?.hasContentProtection) {
          return fail('telegram_forbidden')
        }
        available.set(found, reusableAttachments(found))
      }
      const media = available.get(found).get(binding.attachmentId)
      // Every type but photo is a Telegram document.
      if (media?._ !== (type === 'photo' ? 'inputPhoto' : 'inputDocument')) return fail('media_unavailable')
      selected.set(name, media)
    }
    return { ok: true, selected }
  }

  async function changeRich(data, context, { edit, external }) {
    let content, bindings, replyMarkup, sourceMessage
    try {
      const sourceTypes = ['file', 'url', 'fileId']
      if (edit || external) sourceTypes.push('message')
      if (edit && external) sourceTypes.push('target')
      const parsed = richContent(data?.rich, sourceTypes)
      content = parsed.content
      bindings = parsed.bindings
      sourceMessage = data.sourceMessage
      if (external) {
        if (!only(sourceMessage, ['chatId', 'messageId', 'topicId']) ||
            !bindings.some(binding => binding.source?.type === 'message')) return fail('invalid_input')
      } else if (sourceMessage !== undefined) return fail('invalid_input')
      replyMarkup = formatButtons(data.buttons, edit)
    } catch {
      return fail('invalid_input')
    }

    const prepare = edit ? prepareEdit : prepareSend
    let prepared = await prepare(data)
    if (!prepared.ok) return prepared
    if (edit && !prepared.found.raw.richMessage) return fail('message_unavailable')
    const files = bindings.filter(binding => binding.file?.kind === 'file')
    const remotes = bindings.filter(binding => binding.file && binding.file.kind !== 'file')
    const references = bindings.filter(binding => binding.source)
    if (files.length && (context?.streamMode === 'pipe' ||
        typeof context?.files?.read !== 'function')) return fail('file_read_failed')
    const signal = deadline(context, files.length ? 120_000 : 20_000)
    let resolved
    try {
      signal.throwIfAborted()
      resolved = await richReferences(references, prepared, sourceMessage)
    } catch (error) {
      return telegramFailure(error, 'message_unavailable')
    }
    if (!resolved.ok) return resolved

    let directory, id
    const staged = []
    try {
      if (files.length) {
        try {
          await mkdir(stagingRoot, { recursive: true, mode: 0o700 })
          directory = await mkdtemp(join(stagingRoot, 'rich-'))
          let remaining = mediaUploadLimit
          for (const { name, file } of files) {
            const item = await stageFile(file, join(directory, String(staged.length)), context, readDelegated, remaining, signal)
            staged.push({ ...item, name })
            remaining -= item.input.fileSize
          }
        } catch {
          return fail('file_read_failed')
        }
      }
      if (!edit) {
        try {
          const attachmentPayload = Object.fromEntries([
            ...references.map(({ name, type, source }) => [name, { type, source }]),
            ...staged.map(({ name, contentHash, input: { type, fileName, fileMime } }) =>
              [name, { type, contentHash, fileName, fileMime }]),
            ...remotes.map(({ name, file }) => [name, { type: file.publicType, [file.kind]: file.remote }])
          ])
          id = randomId(external ? 'sendRichFromMessage' : 'sendRich',
            { ...data, topicId: prepared.topicId }, context, {
              content, replyMarkup, ...(bindings.length && { attachments: attachmentPayload }),
              ...(sourceMessage && { sourceMessage })
            })
        } catch {
          return fail('invalid_input')
        }
      }

      const uploaded = new Map(remotes.filter(({ file }) => file.kind === 'fileId').map(({ name, file }) => [name, file.inputId]))
      const uploads = [...staged, ...remotes.filter(({ file }) => file.kind === 'url').map(({ name, file }) => ({ name, input: file.media }))]
      if (uploads.length) {
        try {
          const uploadPeer = await client.resolvePeer(prepared.chat)
          for (const { name, input } of uploads) {
            signal.throwIfAborted()
            const media = await client._normalizeInputMedia(input, { uploadPeer, abortSignal: signal }, true)
            uploaded.set(name, media.id)
          }
        } catch (error) {
          return telegramFailure(error, 'media_unavailable')
        }
      }

      const write = async () => {
        signal.throwIfAborted()
        const richMessage = { ...content, ...(bindings.length && { attachments: Object.fromEntries(
          bindings.map(({ name }) => [name, uploaded.get(name) ?? resolved.selected.get(name)])
        ) }) }
        if (edit) return client.editMessage({
          chatId: prepared.chat, message: data.messageId, richMessage,
          replyMarkup: data.buttons === undefined ? prepared.found.raw.replyMarkup : replyMarkup
        })
        return client.sendRichMessage(prepared.chat, {
          ...prepared.options, content: richMessage, replyMarkup, randomId: id, abortSignal: signal
        })
      }
      try {
        let message
        try {
          message = await write()
        } catch (error) {
          if (!references.length || !isExpiredFileReference(error)) throw error
          signal.throwIfAborted()
          if (edit) {
            prepared = await prepareEdit(data)
            if (!prepared.ok) return prepared
            if (!prepared.found.raw.richMessage) return fail('message_unavailable')
          }
          resolved = await richReferences(references, prepared, sourceMessage)
          if (!resolved.ok) return resolved
          message = await write()
        }
        return edit ? await completeEdit(data, message, prepared.topicId) : await completeSend(data, message, prepared.topicId)
      } catch (error) {
        if (edit && error?.text === 'MESSAGE_NOT_MODIFIED') return completeEdit(data, prepared.found, prepared.topicId)
        const code = isExpiredFileReference(error) ? 'media_unavailable' : 'outcome_unknown'
        return telegramFailure(error, code)
      }
    } finally {
      await removeStagedFiles(staged, directory)
    }
  }

  return {
    sendMedia: (data, context) => sendFiles(data, context, false),
    sendAlbum: (data, context) => sendFiles(data, context, true),
    sendRich: (data, context) => changeRich(data, context, { edit: false, external: false }),
    editRich: (data, context) => changeRich(data, context, { edit: true, external: false }),
    sendRichFromMessage: (data, context) => changeRich(data, context, { edit: false, external: true }),
    editRichFromMessage: (data, context) => changeRich(data, context, { edit: true, external: true })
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

export async function runMessageStream({ method, data, input, getAppId, ...context }, methods) {
  const operation = Object.hasOwn(streamOperations, method) ? streamOperations[method] : undefined
  if (!operation) return fail('invalid_input')
  if (typeof methods?.[operation.method] !== 'function') return fail('not_ready')
  let body
  try {
    const bytes = await readBounded(input, messageStreamLimit)
    body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    const bodyKeys = operation.rich ? ['rich', 'buttons'] : ['text', 'entities', 'buttons']
    if (!only(body, bodyKeys) || !has(body, operation.rich ? 'rich' : 'text')) return fail('invalid_input')
  } catch {
    return fail('invalid_input')
  }
  try {
    context.signal.throwIfAborted()
    const appId = operation.method === 'send' || operation.method === 'sendRich' ? await getAppId() : undefined
    context.signal.throwIfAborted()
    return await methods[operation.method]({ ...data, ...body }, { ...context, appId, streamMode: 'pipe' })
  } catch {
    return fail('outcome_unknown')
  }
}
