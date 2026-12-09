import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { openHistoryStore } from '../src/store-db.mjs'
import { runStoreProcess } from '../src/store-process.mjs'

test('the store entrypoint serves searches on the process socket and uses the configured database', { timeout: 5000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'pappai-telegram-db-'))
  const databasePath = join(directory, 'index', 'messages.sqlite')
  const socketPath = process.platform === 'win32' ? '\\\\.\\pipe\\pappai-' + randomUUID() : join(directory, 'rpc')
  const server = createServer()
  try {
    server.listen(socketPath)
    await once(server, 'listening')
    const connected = once(server, 'connection')
    const worker = spawn(process.execPath, [fileURLToPath(new URL('../src/store.mjs', import.meta.url))], {
      env: { ...process.env, TELEGRAM_STORE_DATABASE_PATH: databasePath, PAPPAI_PROCESS_SOCKET: socketPath },
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let stdout = ''
    let stderr = ''
    worker.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk })
    worker.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
    const closed = once(worker, 'close')
    try {
      const [socket] = await Promise.race([connected, closed.then(() => assert.fail(stderr))])
      const lines = createInterface({ input: socket })
      const response = once(lines, 'line')
      socket.write(JSON.stringify({ id: 'search', method: 'telegram.history.search', data: { botAppId: 'bot' } }) + '\n')
      const [line] = await response
      assert.deepEqual(JSON.parse(line), { id: 'search', result: { ok: true, messages: [] } })
      socket.end()
      const [status] = await closed
      assert.equal(status, 0, stderr)
      assert.equal(stdout, '')
      assert.ok(statSync(databasePath).size > 0)
    } finally {
      if (worker.exitCode === null) worker.kill()
    }
  } finally {
    server.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('store uses the event envelope to issue scoped reads and publish resolved deletions', async () => {
  const now = Date.parse('2026-12-03T12:00:00Z')
  const store = openHistoryStore(':memory:', { now: () => now })
  const input = new PassThrough()
  const output = new PassThrough()
  const records = createInterface({ input: output })[Symbol.asyncIterator]()
  const worker = runStoreProcess({ store, input, output })
  const send = record => input.write(JSON.stringify(record) + '\n')
  const receive = async () => JSON.parse((await records.next()).value)
  const address = { chatId: '765', messageId: 250, topicId: 2 }
  const message = {
    messageId: address.messageId, sentAt: new Date(now - 1000).toISOString(),
    kind: 'text', text: 'message summary'
  }
  try {
    send({ event: 'telegram.message.created', from: 'trusted-bot', data: {
      botAppId: 'forged-bot', chatId: address.chatId, topicId: address.topicId, message
    } })
    const read = await receive()
    assert.equal(read.method, 'call')
    assert.deepEqual(read.params, {
      node: 'trusted-bot', method: 'telegram.message.get', data: address, timeoutMs: 15_000
    })
    send({ id: read.id, result: { ok: true, message: { ...message, ...address, text: 'comprehensive payload' } } })
    const edit = { ...message, editedAt: new Date(now).toISOString(), text: 'edited summary' }
    send({ event: 'telegram.message.edited', from: 'trusted-bot', data: {
      chatId: address.chatId, topicId: address.topicId, message: edit
    } })
    const readEdit = await receive()
    assert.deepEqual(readEdit.params, read.params)
    send({ id: readEdit.id, result: { ok: true, message: { ...edit, ...address, text: 'edited comprehensive payload' } } })
    send({ id: 'search-1', method: 'telegram.history.search', data: { botAppId: 'trusted-bot', query: 'comprehensive' } })
    const result = await receive()
    assert.deepEqual(result, { id: 'search-1', result: { ok: true, messages: [{
      botAppId: 'trusted-bot', ...address, sentAt: message.sentAt, editedAt: edit.editedAt,
      kind: 'text', hasFiles: false, attachmentTypes: []
    }] } })
    send({ event: 'telegram.message.deletedUnresolved', from: 'trusted-bot', data: { messageId: address.messageId } })
    const publish = await receive()
    assert.equal(publish.method, 'publish')
    assert.deepEqual(publish.params, {
      event: 'telegram.history.message.deleted', data: { botAppId: 'trusted-bot', ...address }
    })
    send({ id: 'search-2', method: 'telegram.history.search', data: { botAppId: 'trusted-bot' } })
    assert.deepEqual(await receive(), { id: 'search-2', result: { ok: true, messages: [] } })
  } finally {
    input.end()
    await worker
    output.end()
    await records.return()
    store.close()
  }
})
