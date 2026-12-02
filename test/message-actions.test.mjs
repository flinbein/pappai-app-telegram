import assert from 'node:assert/strict'
import test from 'node:test'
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
  const publish = createMessagePublisher((event, data) => events.push({ event, data }))
  const client = {
    async getMessages(_chat, [id]) { return [id === 510 ? make() : id === 511 ? make({ id, out: false }) : null] },
    async editMessage(params) { commits.push(params); return make({ message: params.text, editDate: raw.date + 1 }) },
    async deleteMessagesById(...params) { commits.push(params) },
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

test('edit and delete require verified ownership, peer, and topic before mutating', async () => {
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
