import assert from 'node:assert/strict'
import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { openHistoryStore } from '../src/store-db.mjs'
import { runStoreProcess } from '../src/store-process.mjs'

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
