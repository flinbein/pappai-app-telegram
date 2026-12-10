import assert from 'node:assert/strict'
import test from 'node:test'
import { TlBinaryWriter } from '@mtcute/tl-runtime'
import Long from 'long'
import { createMessageMethods } from '../src/messages.mjs'
import { createTelegramClient } from '../src/telegram.mjs'

const address = { chatId: '-1000000000642', topicId: 42, messageId: 510 }
const rawMessage = {
  _: 'message', id: 510, out: true, peerId: { _: 'peerChannel', channelId: 642 },
  date: 1760000000, message: 'Original',
  replyTo: { _: 'messageReplyHeader', replyToMsgId: 42, forumTopic: true }
}
const callback = data => ({ _: 'inlineButtonTypeCallback', data: Buffer.from(data) })
const text = value => ({ _: 'textPlain', text: value })
const disabled = { _: 'inlineButtonTypeDisabled' }
const make = raw => ({ raw, chat: { isForum: true } })

function fixture(fields) {
  let current = { ...rawMessage, ...fields }
  const edits = []
  const events = []
  const callbacks = []
  const client = {
    async getMessages() { return [make(current)] },
    async editMessage(params) {
      edits.push(params)
      current = { ...current, ...(params.replyMarkup && { replyMarkup: params.replyMarkup }), editDate: current.date + 1 }
      return make(current)
    }
  }
  const methods = createMessageMethods(client, (...event) => events.push(event), {
    emit: (name, data) => callbacks.push({ name, data })
  })
  return { methods, edits, events, callbacks }
}

test('disabling ordinary and native rich callbacks keeps unrelated buttons and attachments', async () => {
  const keep = { _: 'keyboardInlineButton', text: 'Keep', type: callback('keep') }
  const close = { _: 'keyboardInlineButton', text: 'Close', type: callback('close'), style: { _: 'keyboardButtonStyle', bgSuccess: true } }
  const native = { _: 'textButton', text: text('Close inline'), type: callback('close') }
  const row = { _: 'pageButton', text: text('Close row'), type: callback('close') }
  const untouched = { _: 'pageButton', text: text('Keep row'), type: callback('keep') }
  const attachment = { _: 'photo', id: 'id', accessHash: 'hash', fileReference: Buffer.from('file') }
  const { methods, edits, events } = fixture({
    replyMarkup: { _: 'replyInlineMarkup', rows: [{ _: 'keyboardInlineButtonRow', buttons: [keep, close] }] },
    richMessage: { _: 'richMessage', rtl: true, photos: [attachment], documents: [], blocks: [
      { _: 'pageBlockParagraph', text: { _: 'textConcat', texts: [text('Choice '), native] } },
      { _: 'pageBlockButtonRow', buttons: [row, untouched] }
    ] }
  })

  assert.deepEqual(await methods.disableCallbacks({ ...address, callbacks: ['close'] }), { ok: true })
  assert.equal(edits.length, 1)
  assert.deepEqual(edits[0].replyMarkup.rows[0].buttons, [keep, { ...close, type: disabled }])
  assert.deepEqual(edits[0].richMessage, {
    _: 'inputRichMessage', rtl: true,
    photos: [{ _: 'inputPhoto', id: 'id', accessHash: 'hash', fileReference: Buffer.from('file') }],
    blocks: [
      { _: 'pageBlockParagraph', text: { _: 'textConcat', texts: [text('Choice '), { ...native, type: disabled }] } },
      { _: 'pageBlockButtonRow', buttons: [{ ...row, type: disabled }, untouched] }
    ]
  })
  assert.equal(edits[0].text, undefined)
  assert.equal(events[0][2], 'telegram.message.edited')
})

test('disabling callbacks checks address and ownership before editing and accepts a no-op', async () => {
  const { methods, edits } = fixture({})
  assert.deepEqual(await methods.disableCallbacks({ ...address, callbacks: [] }), { ok: false, code: 'invalid_input' })
  assert.deepEqual(await methods.disableCallbacks({ ...address, callbacks: ['ф'.repeat(33)] }), { ok: false, code: 'invalid_input' })
  assert.deepEqual(await methods.disableCallbacks({ ...address, topicId: 44, callbacks: ['close'] }),
    { ok: false, code: 'message_unavailable' })
  assert.deepEqual(await fixture({ out: false }).methods.disableCallbacks({ ...address, callbacks: ['close'] }),
    { ok: false, code: 'message_unavailable' })
  assert.deepEqual(await methods.disableCallbacks({ ...address, callbacks: ['close'] }), { ok: true })
  assert.deepEqual(edits, [])
})

test('callback events identify whether payload bytes match an active ordinary or rich button', async () => {
  const keyboard = { _: 'keyboardInlineButton', text: 'Public', type: callback('keyboard') }
  const inline = { _: 'textButton', text: text('Rich link'), type: callback('rich') }
  const { methods, callbacks } = fixture({
    replyMarkup: { _: 'replyInlineMarkup', rows: [{ _: 'keyboardInlineButtonRow', buttons: [keyboard] }] },
    richMessage: { _: 'richMessage', photos: [], documents: [],
      blocks: [{ _: 'pageBlockParagraph', text: { _: 'textConcat', texts: [text('Choice '), inline] } }] }
  })
  async function press(value) {
    await methods.handleUpdate({ name: 'callback_query', data: {
      id: 'native', raw: { _: 'updateBotCallbackQuery', peer: rawMessage.peerId, userId: 43, msgId: 510 },
      data: Buffer.from(value)
    } })
    assert.equal(callbacks.at(-1).name, 'telegram.callback.received')
    return callbacks.at(-1).data.matchesButton
  }
  assert.equal(await press('keyboard'), true)
  assert.equal(await press('rich'), true)
  assert.equal(await press('forged'), false)
  await methods.disableCallbacks({ ...address, callbacks: ['keyboard'] })
  assert.equal(await press('keyboard'), false)
})

test('mtcute serializes native disabled buttons with retained rich attachments and links', async () => {
  const client = createTelegramClient({ apiId: 123, usePfs: true })
  const channelId = rawMessage.peerId.channelId
  const forum = { _: 'channel', id: channelId, megagroup: true, forum: true, title: 'Test' }
  const photoId = Long.fromInt(31)
  const hash = Long.fromInt(30)
  const caption = { _: 'pageCaption', text: text('Photo'), credit: { _: 'textEmpty' } }
  const richPhoto = { _: 'pageBlockPhoto', photoId, caption }
  const mention = { _: 'textMentionName', userId: 23, text: text('Reader') }
  const keyboard = { _: 'keyboardInlineButton', text: 'Close', type: callback('close') }
  const richButton = { _: 'textButton', text: text('Close inline'), type: callback('close') }
  const raw = { ...rawMessage,
    replyMarkup: { _: 'replyInlineMarkup', rows: [{ _: 'keyboardInlineButtonRow', buttons: [keyboard] }] },
    richMessage: { _: 'richMessage', photos: [{ _: 'photo', id: photoId, accessHash: hash, fileReference: Buffer.from('file') }],
      documents: [], blocks: [richPhoto, { _: 'pageBlockParagraph', text: { _: 'textConcat', texts: [mention, richButton] } }] }
  }
  const base = client._client
  const writes = []
  try {
    await client.prepare()
    base.storage.peers.getById = async id => id === 23 ? { _: 'inputPeerUser', userId: id, accessHash: hash } :
      { _: 'inputPeerChannel', channelId, accessHash: hash }
    base.call = async rpc => {
      if (rpc._ === 'channels.getMessages') {
        return { _: 'messages.channelMessages', messages: [raw], chats: [forum], users: [] }
      }
      writes.push(rpc)
      assert.equal(rpc._, 'messages.editMessage')
      assert.ok(TlBinaryWriter.serializeObject(base.mt._writerMap, rpc).length)
      return { _: 'updates', updates: [{ _: 'updateEditChannelMessage', message: { ...raw, editDate: raw.date + 1 } }],
        chats: [forum], users: [], date: raw.date, seq: 1 }
    }
    const methods = createMessageMethods(client, () => {})
    assert.deepEqual(await methods.disableCallbacks({ ...address, callbacks: ['close'] }), { ok: true })
    assert.equal(writes.length, 1)
    assert.deepEqual(writes[0].replyMarkup.rows[0].buttons, [{ ...keyboard, type: disabled }])
    assert.deepEqual(writes[0].richMessage.users, [{ _: 'inputUser', userId: 23, accessHash: hash }])
    assert.deepEqual(writes[0].richMessage.photos, [{ _: 'inputPhoto', id: photoId, accessHash: hash, fileReference: Buffer.from('file') }])
    assert.deepEqual(writes[0].richMessage.blocks, [richPhoto,
      { _: 'pageBlockParagraph', text: { _: 'textConcat', texts: [mention, { ...richButton, type: disabled }] } }])
  } finally {
    await client.destroy()
  }
})
