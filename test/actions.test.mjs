import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openActionsStore } from '../src/actions-db.mjs'
import { createActions } from '../src/actions.mjs'

const address = { botAppId: 'bot', chatId: '-1007', topicId: 40, messageId: 42 }
const date = Date.parse('2026-01-01T00:00:00Z')
const buttons = [[{ type: 'callback', data: 'yes', text: 'Yes' }]]
const config = {
  routeKey: 'chat:40',
  callbacks: {
    yes: { groupId: 'choice', allowedUserIds: ['1'], answerText: 'Accepted', payload: { decision: true } },
    no: { groupId: 'choice' },
    details: {}
  }
}

function fixture(path = ':memory:', beforeCall = () => {}) {
  let time = date
  const calls = []
  const published = []
  const store = openActionsStore(path, { now: () => time, retentionDays: 1 })
  const service = createActions({
    store,
    call: async (node, method, data) => {
      calls.push({ node, method, data })
      await beforeCall(method)
      if (['telegram.message.send', 'telegram.message.edit', 'telegram.message.sendRich', 'telegram.message.editRich'].includes(method)) {
        return { ok: true, message: { ...address, sentAt: new Date(date).toISOString() } }
      }
      return { ok: true }
    },
    publish: async (to, event, data) => { published.push({ to, event, data }) }
  })
  return { ...service, calls, published, store, expire: () => { time += 86_400_000 } }
}

const rpc = (method, data, from = 'agent', id = 'call-1') => ({ method: `telegram.actions.${method}`, data, from, id })
const press = (data, callbackId, userId = '1', override = {}, from = 'bot') => ({
  from,
  data: { ...address, data, callbackId, userId, receivedAt: new Date(date).toISOString(), matchesButton: true, ...override }
})

test('permission, first grouped press and late callback share one durable decision', async () => {
  const app = fixture()
  try {
    const { messageId, ...destination } = address
    await app.handle(rpc('send', { ...destination, text: 'Choose', buttons, actions: config }))
    assert.deepEqual(app.calls[0].data.buttons, buttons)
    assert.equal(app.calls[0].data.actions, undefined)
    await app.callback(press('yes', 'denied', '2'))
    await app.callback(press('yes', 'wrong-topic', '1', { topicId: 1 }))
    await app.callback(press('yes', 'wrong-bot', '1', {}, 'foreign'))
    await app.callback(press('yes', 'forged', '1', { matchesButton: false }))
    await Promise.all([app.callback(press('yes', 'first')), app.callback(press('no', 'late'))])
    assert.equal(app.published.length, 1)
    const [{ to, event, data }] = app.published
    assert.equal(to, 'agent')
    assert.equal(event, 'telegram.actions.pressed')
    assert.equal(data.routeKey, config.routeKey)
    assert.equal(data.callback, 'yes')
    assert.deepEqual(data.payload, { decision: true })
    assert.deepEqual(app.calls.find(call => call.method === 'telegram.message.disableCallbacks')?.data.callbacks.sort(), ['no', 'yes'])
    const answers = app.calls.filter(call => call.method === 'telegram.callback.answer').map(call => call.data)
    assert.deepEqual(answers.map(({ callbackId, text }) => [callbackId, text]), [
      ['denied', undefined], ['forged', undefined], ['first', 'Accepted'], ['late', undefined]
    ])
    assert.deepEqual(await app.handle(rpc('listPresses', { ...address })), { ok: true, presses: [data] })
    assert.equal((await app.handle(rpc('listPresses', address, 'another-agent'))).code, 'message_unavailable')
    assert.equal((await app.handle(rpc('listPresses', { ...address, topicId: 1 }))).code, 'message_unavailable')
  } finally { app.store.close() }
})

test('ordinary and rich edits retain old presses, repeatable buttons and expiration after restart', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'telegram-actions-'))
  const path = join(directory, 'actions.sqlite')
  let app = fixture(path)
  try {
    const { messageId, ...destination } = address
    const rich = { format: 'html', body: '<tg-button type="callback_data" data="yes">Yes</tg-button>' }
    await app.handle(rpc('sendRich', { ...destination, rich, actions: config }))
    assert.deepEqual(app.calls[0].data.rich, rich)
    const queryKey = '1'.repeat(64)
    await app.callback(press('details', 'repeat-1', '1', { queryKey }))
    await app.callback(press('details', 'replayed-1', '1', { queryKey }))
    await app.callback(press('details', 'repeat-2'))
    await app.callback(press('unknown', 'ignored'))
    app.store.close()
    app = fixture(path)
    await app.handle(rpc('editRich', { ...address, rich, actions: { routeKey: 'new', callbacks: { yes: {} } } }))
    await app.callback(press('yes', 'new'))
    const first = await app.handle(rpc('listPresses', { ...address, limit: 2 }))
    assert.deepEqual(first.presses.map(item => item.routeKey), ['chat:40', 'chat:40'])
    const second = await app.handle(rpc('listPresses', { ...address, after: first.nextCursor }))
    assert.deepEqual(second.presses.map(item => item.routeKey), ['new'])
    app.expire()
    const before = app.calls.length
    assert.equal((await app.handle(rpc('editRich', { ...address, rich }))).code, 'message_unavailable')
    assert.equal((await app.handle(rpc('listPresses', address))).code, 'message_unavailable')
    assert.equal(app.calls.length, before)
  } finally {
    app.store.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('a late group press answers while the keyboard edit is pending', async () => {
  const started = Promise.withResolvers()
  const finish = Promise.withResolvers()
  const app = fixture(':memory:', method => {
    if (method === 'telegram.message.disableCallbacks') {
      started.resolve()
      return finish.promise
    }
  })
  try {
    const { messageId, ...destination } = address
    await app.handle(rpc('send', { ...destination, text: 'Choose', buttons, actions: config }))
    const first = app.callback(press('yes', 'first'))
    await started.promise
    await app.callback(press('no', 'late'))
    assert.ok(app.calls.some(call => call.method === 'telegram.callback.answer' && call.data.callbackId === 'late'))
    assert.equal(app.published.length, 1)
    finish.resolve()
    await first
  } finally { app.store.close() }
})

test('oversized event payloads are rejected before sending a message', async () => {
  const app = fixture()
  try {
    const { messageId, ...destination } = address
    assert.deepEqual(await app.handle(rpc('send', {
      ...destination, text: 'Choose', buttons,
      actions: { routeKey: 'example', callbacks: { yes: { payload: 'x'.repeat(6144) } } }
    })), { ok: false, code: 'invalid_input' })
    assert.equal(app.calls.length, 0)
  } finally { app.store.close() }
})
