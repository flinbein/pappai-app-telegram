import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { addAbortListener } from 'node:events'
import { mkdtemp, open, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { Photo, RawDocument } from '@mtcute/node'
import { telegramFailure } from './messages.mjs'

const chunkSize = 512 * 1024
const failure = code => ({ ok: false, code })
const telegramId = id => Number.isInteger(id) && id > 0 && id <= 0x7fffffff

function validAddress(address) {
  return typeof address?.chatId === 'string' && /^-?[1-9][0-9]{0,15}$/.test(address.chatId) &&
    Number.isSafeInteger(Number(address.chatId)) && telegramId(address.messageId) &&
    (address.topicId === undefined || telegramId(address.topicId)) &&
    (address.attachmentId === undefined || (typeof address.attachmentId === 'string' &&
      /^[0-9a-zA-Z_-]{43}$/.test(address.attachmentId)))
}

function validDestination(path) {
  return typeof path === 'string' && posix.isAbsolute(path) && posix.normalize(path) === path &&
    !path.endsWith('/') && !path.includes('\0') && Buffer.byteLength(path) <= 4096
}

function attachments(message) {
  const raw = message?.raw
  if (raw?._ !== 'message') return []
  const { media, richMessage } = raw
  const files = []
  if (media?._ === 'messageMediaPhoto') files.push(media.photo, media.video)
  if (media?._ === 'messageMediaDocument') files.push(media.document)
  if (richMessage?._ === 'richMessage') files.push(...(richMessage.photos ?? []), ...(richMessage.documents ?? []))

  const found = new Map()
  for (const file of files) {
    if (file?._ !== 'photo' && file?._ !== 'document') continue
    let location
    try { location = file._ === 'photo' ? new Photo(file) : new RawDocument(file) }
    catch { continue }
    if (!Number.isSafeInteger(location.fileSize) || location.fileSize < 0) continue
    const attachmentId = createHash('sha256').update(file._ + ':' + file.id.toString()).digest('base64url')
    const metadata = { attachmentId, type: file._, sizeBytes: location.fileSize }
    if (file._ === 'photo') {
      metadata.mimeType = 'image/jpeg'
      metadata.width = location.width
      metadata.height = location.height
    } else {
      if (location.mimeType) metadata.mimeType = location.mimeType
      if (location.fileName) metadata.fileName = location.fileName
    }
    found.set(attachmentId, { metadata, location, file })
  }
  return [...found.values()]
}

export function describeAttachments(message) {
  return attachments(message).map(attachment => attachment.metadata)
}

export function reusableAttachments(message) {
  return new Map(attachments(message).map(({ metadata, file }) => [
    metadata.attachmentId,
    {
      _: file._ === 'photo' ? 'inputPhoto' : 'inputDocument',
      id: file.id,
      accessHash: file.accessHash,
      fileReference: file.fileReference
    }
  ]))
}

class MediaFailure extends Error {
  constructor(code, result = failure(code)) {
    super(code)
    this.result = result
  }
}

async function waitForLookup(lookup, signal) {
  if (!signal) return lookup()
  signal.throwIfAborted()
  const cancelled = Promise.withResolvers()
  const listener = addAbortListener(signal, () => cancelled.reject(signal.reason))
  try { return await Promise.race([lookup(), cancelled.promise]) }
  finally { listener[Symbol.dispose]() }
}

export function isExpiredFileReference(error) {
  return /^(?:FILEREF_UPGRADE_NEEDED|FILE_REFERENCE_(?:(?:\d+|%d)_)?(?:EMPTY|EXPIRED|INVALID))$/.test(error?.text)
}

async function* chunks(client, location, signal) {
  let dcId = location.dcId
  for (let offset = 0; offset < location.fileSize;) {
    signal?.throwIfAborted()
    const timeout = AbortSignal.timeout(30_000)
    const abortSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
    const read = () => client.downloadChunk({ location, dcId, offset, limit: chunkSize, abortSignal,
      maxRetryCount: 1, floodSleepThreshold: 0 })
    let chunk
    try { chunk = await read() }
    catch (error) {
      const migration = /^FILE_MIGRATE_(\d+|%d)$/.exec(error?.text)
      const newDc = migration && (error.newDc ?? Number(migration[1]))
      if (!Number.isInteger(newDc) || newDc <= 0 || newDc === dcId) throw error
      dcId = newDc
      chunk = await read()
    }
    signal?.throwIfAborted()
    if (chunk.length !== Math.min(chunkSize, location.fileSize - offset)) throw new MediaFailure('media_unavailable')
    offset += chunk.length
    yield chunk
  }
}

export function createMediaMethods(client, findMessage) {
  async function select(address, signal, attachmentId = address.attachmentId) {
    signal?.throwIfAborted()
    let found
    try { found = await waitForLookup(() => findMessage(address, address.messageId, signal), signal) }
    catch (error) {
      const result = telegramFailure(error, 'message_unavailable')
      throw new MediaFailure(result.code, result)
    }
    signal?.throwIfAborted()
    if (!found) throw new MediaFailure('message_unavailable')
    const available = attachments(found)
    if (attachmentId === undefined && available.length > 1) throw new MediaFailure('attachment_required')
    const selected = attachmentId === undefined ? available[0] :
      available.find(item => item.metadata.attachmentId === attachmentId)
    if (!selected) throw new MediaFailure('media_unavailable')
    return selected
  }

  function mediaFailure(error, signal) {
    if (signal?.aborted) return failure('cancelled')
    return error instanceof MediaFailure ? error.result : telegramFailure(error, 'media_unavailable')
  }

  async function* streamChunks(address, signal) {
    const selected = await select(address, signal)
    let emitted = false
    try {
      for await (const chunk of chunks(client, selected.location, signal)) {
        emitted = true
        yield chunk
      }
    } catch (error) {
      if (emitted || !isExpiredFileReference(error)) throw error
      const refreshed = await select(address, signal, selected.metadata.attachmentId)
      yield* chunks(client, refreshed.location, signal)
    }
  }

  async function stage(path, attachment, signal) {
    let file
    try { file = await open(path, 'w', 0o600) }
    catch { throw new MediaFailure('file_write_failed') }
    try {
      for await (const chunk of chunks(client, attachment.location, signal)) {
        try { await file.writeFile(chunk) }
        catch { throw new MediaFailure('file_write_failed') }
      }
    } finally {
      try { await file.close() }
      catch { throw new MediaFailure('file_write_failed') }
    }
  }

  return {
    async download(address, { callId, copyFile, signal } = {}) {
      if (!validAddress(address) || !validDestination(address.destinationPath) ||
          typeof callId !== 'string' || typeof copyFile !== 'function') return failure('invalid_input')
      let directory
      try {
        let selected = await select(address, signal)
        const temp = process.platform === 'win32' ? tmpdir() : '/tmp'
        try { directory = await mkdtemp(join(temp, 'pappai-telegram-media-')) }
        catch { throw new MediaFailure('file_write_failed') }
        const path = join(directory, 'attachment')
        try { await stage(path, selected, signal) }
        catch (error) {
          if (!isExpiredFileReference(error)) throw error
          selected = await select(address, signal, selected.metadata.attachmentId)
          await stage(path, selected, signal)
        }
        signal?.throwIfAborted()
        try {
          const result = await copyFile({ callId, from: { self: path }, to: { caller: address.destinationPath } })
          if (result?.bytesCopied !== selected.location.fileSize) return failure('file_write_failed')
          return { ok: true, bytesWritten: result.bytesCopied }
        } catch { return failure('file_write_failed') }
      } catch (error) {
        return mediaFailure(error, signal)
      } finally {
        if (directory) await rm(directory, { recursive: true, force: true })
      }
    },
    async stream(address, { output, signal } = {}) {
      if (!validAddress(address) || !output) return failure('invalid_input')
      try {
        await pipeline(({ signal }) => streamChunks(address, signal), output, { end: false, signal })
        return { ok: true }
      } catch (error) { return mediaFailure(error, signal) }
    }
  }
}

function childExit(child, onError = () => {}) {
  return new Promise(resolve => {
    child.once('error', () => { onError(); resolve(1) })
    child.once('close', code => resolve(code ?? 1))
  })
}

export async function runDownloadStream(callId, data, methods, spawnChild = spawn) {
  const options = { stdio: ['ignore', 'ignore', 'ignore'] }
  const cancel = new AbortController()
  let code = 1
  let child
  let watcher
  try {
    child = spawnChild('pappai', ['response', callId, 'stdout'], { ...options, stdio: ['pipe', 'ignore', 'ignore'] })
    const abort = () => cancel.abort()
    const closed = childExit(child, abort)
    child.once('close', () => { if (!child.stdin.writableFinished) abort() })
    child.stdin.once('error', abort)
    child.stdin.once('close', () => { if (!child.stdin.writableFinished) abort() })
    // The writer CLI waits for stdin and cannot detect a closed call until its next write.
    watcher = spawnChild('pappai', ['response', callId, 'term', '--watch'], options)
    watcher.once('close', abort)
    watcher.once('error', abort)
    const result = await methods?.stream(data, { output: child.stdin, signal: cancel.signal })
    child.stdin.end()
    const writerCode = await closed
    if (result?.ok && writerCode === 0 && !cancel.signal.aborted) code = 0
  } finally {
    if (child?.stdin && !child.stdin.writableEnded) child.stdin.destroy()
    try { await childExit(spawnChild('pappai', ['response', callId, 'exit', String(code)], options)) }
    finally { watcher?.kill() }
  }
}
