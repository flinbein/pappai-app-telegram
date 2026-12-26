import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable, Writable } from 'node:stream'
import test from 'node:test'
import * as bridge from '../src/stream-worker.mjs'
import * as server from '../src/bot-streams.mjs'

const address = { chatId: '123', messageId: 7 }
const call = { callId: 'call-1', callerId: 'caller', data: address }
const bytes = Buffer.from([255, 0, 10, 128, 23])

async function fixture(t, messages) {
  const directory = await mkdtemp(join(tmpdir(), 'telegram-stream-'))
  const socketPath = process.platform === 'win32' ? '\\\\.\\pipe\\pappai-' + randomUUID() : join(directory, 'rpc')
  t.after(() => rm(directory, { recursive: true, force: true }))
  const listener = await server.startBotStreamServer({ socketPath, getMessages: () => messages, getAppId: () => 'bot-app' })
  t.after(() => listener.close())
  return async (method, body = [], signal) => {
    const chunks = []
    const output = new Writable({ write(chunk, _, callback) { chunks.push(chunk); callback() } })
    const code = await bridge.runStreamWorker({ socketPath, call: { ...call, method }, input: Readable.from(body), output, signal })
    return { code, bytes: Buffer.concat(chunks) }
  }
}

test('stream trigger proxies bytes and reports a late failure', async t => {
  let successful = true
  const run = await fixture(t, { media: { async stream(data, { output }) {
    assert.deepEqual(data, address)
    output.write(bytes)
    return { ok: successful }
  } } })
  assert.deepEqual(await run('telegram.media.stream'), { code: 0, bytes })
  successful = false
  assert.equal((await run('telegram.media.stream')).code, 1)
})

test('stream trigger preserves sender identity and rejects address overrides', async t => {
  const result = { ok: true, messageId: 8 }
  const run = await fixture(t, { async send(data, context) {
    assert.deepEqual(data, { ...address, text: 'a📎' })
    assert.deepEqual([context.callerId, context.callId, context.appId, context.streamMode], ['caller', 'call-1', 'bot-app', 'pipe'])
    return result
  } })
  const response = await run('telegram.message.sendStream', [Buffer.from('{"text":"a📎"}')])
  assert.equal(response.code, 0)
  assert.deepEqual(JSON.parse(response.bytes), result)
  const rejected = await run('telegram.message.sendStream', [Buffer.from('{"text":"a📎","chatId":"1"}')])
  // The manifest reads stdout as the JSON result, so a domain failure still exits successfully.
  assert.equal(rejected.code, 0)
  assert.deepEqual(JSON.parse(rejected.bytes), { ok: false, code: 'invalid_input' })
})

test('closing a trigger cancels a download before the first byte', async t => {
  const started = Promise.withResolvers()
  const cancelled = Promise.withResolvers()
  const run = await fixture(t, { media: { async stream(_, { signal }) {
    signal.addEventListener('abort', () => cancelled.resolve(), { once: true })
    started.resolve()
    await cancelled.promise
    return { ok: false }
  } } })
  const cancel = new AbortController()
  const response = run('telegram.media.stream', [], cancel.signal)
  await started.promise
  cancel.abort()
  assert.equal((await response).code, 1)
  await cancelled.promise
})

test('a second bot cannot replace an active stream socket', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'telegram-stream-owner-'))
  const socketPath = process.platform === 'win32' ? '\\\\.\\pipe\\pappai-' + randomUUID() : join(directory, 'rpc')
  const options = { socketPath, getMessages: () => undefined, getAppId: () => 'bot-app' }
  const listener = await server.startBotStreamServer(options)
  t.after(() => {
    listener.close()
    return rm(directory, { recursive: true, force: true })
  })
  await assert.rejects(async () => {
    const duplicate = await server.startBotStreamServer(options)
    duplicate.close()
  }, /already active|EADDRINUSE/)
})
