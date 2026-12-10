import assert from 'node:assert/strict'
import test from 'node:test'
import Long from 'long'
import { createMessageMethods, createMessagePublisher } from '../src/messages.mjs'

const chatId = '-1000000000642'
const address = { chatId, topicId: 42, messageId: 510 }
const raw = { _: 'message', id: 510, out: true, peerId: { _: 'peerChannel', channelId: 642 },
  date: 1760000000, message: 'Original',
  replyTo: { _: 'messageReplyHeader', replyToMsgId: 42, forumTopic: true } }
const make = fields => ({ chat: { isForum: true }, raw: { ...raw, ...fields } })

function fixture() {
  const events = []
  const commits = []
  const accepted = new Map()
  const removed = new Set()
  const publish = createMessagePublisher((event, data) => events.push({ event, data }))
  const client = {
    async getMessages(_chat, [id]) { return [removed.has(id) ? null : id === 510 ? make() : id === 511 ? make({ id, out: false }) : null] },
    async editMessage(params) { commits.push(params); return make({ message: params.text, editDate: raw.date + 1 }) },
    async deleteMessagesById(chat, ids, options) {
      commits.push({ chat, ids, options })
      for (const id of ids) removed.add(id)
    },
    async answerCallbackQuery(...params) { commits.push(params) },
    async sendMedia(_chat, media, options) {
      const key = options.randomId.toString()
      if (accepted.has(key)) return accepted.get(key)
      const message = make({ id: 600 + accepted.size, message: '', media: { _: 'messageMediaDice', value: 3 } })
      accepted.set(key, message)
      commits.push(media)
      if (accepted.size === 1) throw Error('Simulated loss after acceptance')
      return message
    }
  }
  const methods = createMessageMethods(client, publish, { botId: '44', emit: (event, data) => events.push({ event, data }) })
  return { methods, commits, events }
}

test('edit checks ownership and both edit and delete check the message address', async () => {
  const { methods, commits, events } = fixture()
  assert.equal((await methods.edit({ ...address, topicId: 43, text: 'Wrong' })).code, 'message_unavailable')
  assert.equal((await methods.edit({ ...address, messageId: 511, text: 'Wrong' })).code, 'message_unavailable')
  assert.equal((await methods.delete({ ...address, chatId: '-1000000000643' })).code, 'message_unavailable')
  assert.deepEqual(commits, [])
  assert.equal((await methods.edit({ ...address, text: 'Edited', buttons: [] })).message.text, 'Edited')
  assert.deepEqual(commits[0].replyMarkup.buttons, [])
  await methods.handleUpdate({ name: 'edit_message', data: make({ message: 'Edited', editDate: raw.date + 1 }) })
  assert.equal((await methods.delete(address)).ok, true)
  assert.deepEqual(events.map(({ event, data }) => [event, data.topicId]),
    [['telegram.message.edited', 42], ['telegram.message.deleted', 42]])
})

test('global deletion emits only the ID and callback tokens are scoped and single-use', async () => {
  const { methods, commits, events } = fixture()
  await methods.handleUpdate({ name: 'delete_message', data: { messageIds: [17], channelId: null } })
  assert.deepEqual(events.pop(), { event: 'telegram.message.deletedUnresolved', data: { messageId: 17 } })
  const callback = { id: 'native', raw: { _: 'updateBotCallbackQuery', peer: raw.peerId, userId: 43,
    msgId: 510 }, data: Buffer.from([255, 0]) }
  await methods.handleUpdate({ name: 'callback_query', data: callback })
  const { event, data } = events.pop()
  assert.equal(event, 'telegram.callback.received')
  assert.equal(data.dataBase64, '/wA=')
  assert.equal(data.data, undefined)
  assert.equal(data.topicId, 42)
  const input = { ...address, callbackId: data.callbackId, text: 'Done' }
  assert.equal((await methods.answerCallback({ ...input, topicId: 43 })).code, 'message_unavailable')
  assert.equal((await methods.answerCallback(input)).ok, true)
  assert.equal((await methods.answerCallback(input)).code, 'callback_expired')
  assert.equal(commits.length, 1)
})

test('callback query keys survive native redelivery without reusing answer handles', async () => {
  const { methods, events } = fixture()
  const query = value => {
    const queryId = Long.fromString(value)
    return { name: 'callback_query', data: { id: queryId, data: Buffer.from('test'), raw: {
      _: 'updateBotCallbackQuery', peer: raw.peerId, userId: 43, msgId: 510, queryId
    } } }
  }
  const nativeId = '-8000000000000000000'
  await methods.handleUpdate(query(nativeId))
  await methods.handleUpdate(query(nativeId))
  await methods.handleUpdate(query('-8000000000000000001'))
  const [first, duplicate, other] = events.map(record => record.data)
  assert.match(first.queryKey, /^[0-9a-f]{64}$/)
  assert.equal(duplicate.queryKey, first.queryKey)
  assert.notEqual(duplicate.callbackId, first.callbackId)
  assert.notEqual(other.queryKey, first.queryKey)
  assert.equal(JSON.stringify(first).includes(nativeId), false)
})

test('a dice retry uses the original call ID while a fresh call rolls again', async () => {
  const { methods, commits } = fixture()
  const input = { chatId, replyToMessageId: 510, topicId: 42, emoji: '🎲' }
  const context = { callerId: 'one', appId: 'bot', callId: 'first' }
  assert.equal((await methods.sendDice(input, context)).code, 'outcome_unknown')
  const retry = await methods.sendDice({ ...input, retryOfCallId: 'first' }, { ...context, callId: 'second' })
  const secondRetry = await methods.sendDice({ ...input, retryOfCallId: 'first' }, { ...context, callId: 'third' })
  assert.equal(retry.message.messageId, 600)
  assert.deepEqual(secondRetry, retry)
  const fresh = await methods.sendDice(input, { ...context, callId: 'fourth' })
  assert.equal(fresh.message.messageId, 601)
  assert.equal(commits.length, 2)
  const byKey = { ...input, idempotencyKey: 'prior-known' }
  const lostResponse = await methods.sendDice(byKey, { ...context, callId: 'lost' })
  const retryByKey = await methods.sendDice(byKey, { ...context, callId: 'again' })
  assert.deepEqual(lostResponse, retryByKey)
  assert.equal(commits.length, 3)
})

test('rich snapshots expose plain block text and omit Telegram-specific link targets', async () => {
  const events = []
  const rich = make({ message: '', richMessage: { _: 'richMessage', photos: [], documents: [], blocks: [
    { _: 'pageBlockHeader', text: { _: 'textPlain', text: 'Summary' } },
    { _: 'pageBlockParagraph', text: { _: 'textConcat', texts: [
      { _: 'textPlain', text: 'Open ' },
      { _: 'textUrl', text: { _: 'textBold', text: { _: 'textPlain', text: 'report' } }, url: 'https://example.test/hidden' }
    ] } }
  ] } })
  const client = { async getMessages() { return [rich] } }
  const methods = createMessageMethods(client, createMessagePublisher((event, data) => events.push({ event, data })))
  const result = await methods.get(address)
  assert.equal(result.message.kind, 'rich')
  assert.equal(result.message.text, 'Summary\nOpen report')
  assert.deepEqual(result.message.rich.blocks, [
    { type: 'pageBlockHeader', text: 'Summary' }, { type: 'pageBlockParagraph', text: 'Open report' }
  ])
  await methods.handleUpdate({ name: 'new_message', data: rich })
  assert.equal(events[0].data.message.text, result.message.text)
  assert.equal(events[0].data.message.rich, undefined)
  assert.ok(!JSON.stringify(result).includes('example.test'))
})

test('a fresh incoming dice is sent to Telegram for deletion and checked again', async () => {
  const events = []
  const calls = []
  const message = { raw: { ...raw, date: Math.floor(Date.now() / 1000) - 60, out: false,
    peerId: { _: 'peerUser', userId: 42 }, media: { _: 'messageMediaDice', emoticon: '🎲', value: 5 } } }
  const client = {
    async getMessages(chat, ids) {
      calls.push({ chat, ids })
      return [calls.length === 1 ? message : null]
    },
    async deleteMessagesById(chat, ids, options) { calls.push({ chat, ids, options }) }
  }
  const methods = createMessageMethods(client, () => {}, { emit: (...args) => events.push(args) })
  assert.deepEqual(await methods.delete({ ...address, chatId: '42' }), { ok: true })
  assert.deepEqual(calls, [
    { chat: 42, ids: [510] },
    { chat: 42, ids: [510], options: { revoke: true } },
    { chat: 42, ids: [510] }
  ])
  assert.equal(events[0][0], 'telegram.message.deleted')
  assert.equal(events[0][1].topicId, 42)
})

test('a delete RPC failure is reported and never publishes a deletion', async () => {
  let reads = 0
  const client = {
    async getMessages() { reads++; return [make({ out: false })] },
    async deleteMessagesById() { throw Object.assign(Error(), { text: 'MESSAGE_DELETE_FORBIDDEN' }) }
  }
  const methods = createMessageMethods(client, () => {}, { emit: () => assert.fail('Unexpected deletion event') })
  assert.deepEqual(await methods.delete(address), { ok: false, code: 'telegram_forbidden' })
  assert.equal(reads, 1)
})

test('a failed verification after a delete attempt leaves the outcome unknown', async () => {
  let reads = 0
  const client = {
    async getMessages() {
      if (++reads === 1) return [make()]
      throw Object.assign(Error(), { text: 'MESSAGE_ID_INVALID' })
    },
    async deleteMessagesById() {}
  }
  const methods = createMessageMethods(client, () => {}, { emit: () => assert.fail('Unexpected deletion event') })
  assert.deepEqual(await methods.delete(address), { ok: false, code: 'outcome_unknown' })
})

test('an accepted Telegram delete with no effect is not reported or published as success', async () => {
  const events = []
  const client = {
    async getMessages() { return [make()] },
    async deleteMessagesById() {}
  }
  const methods = createMessageMethods(client, () => {}, { emit: (...args) => events.push(args) })
  assert.deepEqual(await methods.delete(address), { ok: false, code: 'outcome_unknown' })
  assert.deepEqual(events, [])
})

test('a lost delete response can still be confirmed by Telegram', async () => {
  let reads = 0
  const client = {
    async getMessages() { return [++reads === 1 ? make() : null] },
    async deleteMessagesById() { throw Error('RPC response was lost') }
  }
  const methods = createMessageMethods(client, () => {})
  assert.deepEqual(await methods.delete(address), { ok: true })
})
