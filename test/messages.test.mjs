import assert from 'node:assert/strict'
import test from 'node:test'
import { BotKeyboard } from '@mtcute/node'
import { createMessageMethods, createMessagePublisher, inlineButtons } from '../src/messages.mjs'

const chatId = '-1000000000642'
const peer = { _: 'peerChannel', channelId: 642 }
const forum = { id: Number(chatId), isForum: true }
const make = (raw = {}, chat = forum) => ({
  chat,
  raw: { _: 'message', id: 501, peerId: peer, fromId: { _: 'peerUser', userId: 42 },
    date: 1760000000, message: 'Hello', ...raw }
})
const header = (msg, top) => ({ _: 'messageReplyHeader', replyToMsgId: msg, ...(top && { replyToTopId: top }), forumTopic: true })

function fixture(entries = [], chat = forum) {
  const calls = []
  const events = []
  const client = {
    async getMessages(_chat, [id]) { return [entries.find(entry => entry.raw.id === id) ?? null] },
    async getChat() { return chat },
    async sendText(to, text, options) {
      calls.push({ to, text, options })
      const replyTo = options.replyTo && {
        _: 'messageReplyHeader', replyToMsgId: options.replyTo,
        replyToTopId: options.threadId, forumTopic: Boolean(options.threadId)
      }
      const result = make({ id: 700 + calls.length, out: true, replyTo }, chat)
      if (entries.some(item => item.raw.id === options.replyTo && item.raw.action?._ === 'messageActionTopicCreate')) {
        entries.push(make({ ...result.raw, replyTo: { ...replyTo, forumTopic: true } }, chat))
      }
      return result
    }
  }
  const publish = createMessagePublisher((event, data) => events.push({ event, data }))
  return { calls, events, publish, methods: createMessageMethods(client, publish) }
}

test('incoming summaries keep the original Unicode length and fit pappai JSON', () => {
  const { publish, events } = fixture()
  const msg = make({ message: '📎'.repeat(3600), replyTo: header(485, 42),
    entities: [{ _: 'messageEntityBold', offset: 0, length: 2 }] })
  publish(msg, 'telegram')
  publish(msg, 'pappai')
  assert.equal(events.length, 1)
  const { event, data } = events[0]
  assert.equal(event, 'telegram.message.created')
  assert.equal(data.chatId, chatId)
  assert.equal(data.topicId, 42)
  assert.equal(data.message.length, 3600)
  assert.equal([...data.message.text].length, 1000)
  assert.equal(data.message.truncated, true)
  assert.ok(!('entities' in data.message))
  assert.ok(Buffer.byteLength(JSON.stringify({ event, data })) <= 10240)
})

test('incoming updates wait for publication and retry after a routing failure', async () => {
  const message = make()
  let attempts = 0
  const publish = createMessagePublisher((_event, _data, acknowledged) => {
    assert.equal(acknowledged, true)
    if (++attempts === 1) return Promise.reject(Error('Controller unavailable'))
    return Promise.resolve()
  })
  const methods = createMessageMethods({}, publish)
  await assert.rejects(methods.handleUpdate({ name: 'new_message', data: message }), /Controller unavailable/)
  await methods.handleUpdate({ name: 'new_message', data: message })
  await methods.handleUpdate({ name: 'new_message', data: message })
  assert.equal(attempts, 2)
})

test('General is confirmed by forum context and an unflagged thread is ambiguous', () => {
  const { publish, events } = fixture()
  publish(make({ id: 501 }), 'telegram')
  publish(make({ id: 502, replyTo: { _: 'messageReplyHeader', replyToMsgId: 33, replyToTopId: 30 } }), 'telegram')
  publish(make({ id: 503 }, { ...forum, isForum: false }), 'telegram')
  assert.deepEqual(events.map(item => item.data.topicId), [1, undefined, undefined])
})

test('get and reply reject another topic or a different chat before returning content or sending', async () => {
  const message = make({ replyTo: header(490, 42) })
  const { methods, calls } = fixture([message])
  for (const address of [{ chatId, topicId: 43 }, { chatId: '-1000000000643', topicId: 42 }]) {
    assert.equal((await methods.get({ ...address, messageId: 501 })).code, 'message_unavailable')
    assert.equal((await methods.send({ ...address, text: 'reply', replyToMessageId: 501 })).code, 'message_unavailable')
  }
  assert.equal(calls.length, 0)
  const result = await methods.get({ chatId, topicId: 42, messageId: 501 })
  assert.equal(result.message.text, 'Hello')
})

test('a hidden Telegram edit such as a reaction is not reported as an edit', async () => {
  const hidden = make({ editDate: 1760000300, editHide: true })
  const { methods, events } = fixture([hidden])
  await methods.handleUpdate({ name: 'edit_message', data: hidden })
  assert.deepEqual(events, [])
  const result = await methods.get({ chatId, topicId: 1, messageId: 501 })
  assert.ok(!('editedAt' in result.message))
})

test('replies keep the destination topic and a fresh topic send validates its root', async () => {
  const root = make({ _: 'messageService', id: 42, action: { _: 'messageActionTopicCreate' } })
  const ordinary = make({ id: 43, replyTo: header(490, 42) })
  const { methods, calls, events } = fixture([root, ordinary])
  assert.equal((await methods.send({ chatId, topicId: 42, text: 'reply', replyToMessageId: 43 })).ok, true)
  assert.equal(calls[0].options.replyTo, 43)
  assert.equal(calls[0].options.threadId, 42)
  assert.equal(events[0].data.topicId, 42)
  assert.equal((await methods.send({ chatId, topicId: 43, text: 'wrong topic' })).code, 'message_unavailable')
  assert.equal((await methods.send({ chatId, topicId: 42, text: 'new message' })).ok, true)
  assert.equal(calls[1].options.replyTo, 42)
  assert.equal(calls[1].options.threadId, undefined)
  assert.equal(events[1].data.topicId, 42)
  assert.equal((await methods.send({ chatId, topicId: 1, text: 'General' })).ok, true)
  assert.equal(calls[2].options.replyTo, undefined)
})

test('destination requires canonical safe IDs and entities do not split UTF-16 surrogate pairs', async () => {
  const { methods, calls } = fixture()
  assert.equal((await methods.send({ chatId: '00042', text: 'invalid' })).code, 'invalid_input')
  assert.equal((await methods.send({ chatId, text: '📎', entities: [{ type: 'bold', offset: 0, length: 1 }] })).code, 'invalid_input')
  assert.equal((await methods.send({ chatId, text: '📎', entities: [{ type: 'bold', offset: 0, length: 2 }] })).ok, true)
  assert.deepEqual(calls[0].text, { text: '📎', entities: [{ _: 'messageEntityBold', offset: 0, length: 2 }] })
})

test('a short send result in an unconfirmed topic is not published as General', async () => {
  const events = []
  const root = make({ _: 'messageService', id: 42, action: { _: 'messageActionTopicCreate' } })
  const client = {
    async getMessages(_chat, [id]) { return [id === 42 ? root : null] },
    async sendText() {
      return make({ id: 701, out: true, replyTo: { _: 'messageReplyHeader', replyToMsgId: 42 } })
    }
  }
  const methods = createMessageMethods(client, createMessagePublisher((...event) => events.push(event)))
  assert.deepEqual(await methods.send({ chatId, topicId: 42, text: 'Reply' }),
    { ok: false, code: 'outcome_unknown' })
  assert.deepEqual(events, [])
})

test('a message sent without sound is marked silent only in its creation event', async () => {
  const quiet = make({ silent: true })
  const loud = make({ id: 502, silent: false })
  const { methods, events, publish } = fixture([quiet])
  publish(quiet, 'telegram')
  publish(loud, 'telegram')
  publish(make({ id: 503, silent: true, editDate: 1760000300 }), 'telegram', 'telegram.message.edited')
  assert.equal(events[0].data.message.silent, true)
  assert.ok(!('silent' in events[1].data.message))
  assert.equal(events[2].event, 'telegram.message.edited')
  assert.ok(!('silent' in events[2].data.message))
  const read = await methods.get({ chatId, topicId: 1, messageId: 501 })
  assert.ok(!('silent' in read.message))
})

test('inline keyboards accept every supported button type with style', () => {
  const markup = BotKeyboard._convertToTl(inlineButtons([
    [{ type: 'url', text: 'Open', url: 'https://example.com', style: 'primary' },
      { type: 'callback', text: 'Go', data: 'go', style: 'danger', iconCustomEmojiId: '5368324170671202286' }],
    [{ type: 'copy_text', text: 'Copy', copyText: 'secret code' }, { type: 'disabled', text: 'Off' }],
    [{ type: 'switch_inline_query', text: 'Share', query: 'q' },
      { type: 'switch_inline_query_current_chat', text: 'Here', query: '' }],
    [{ type: 'switch_inline_query_chosen_chat', text: 'Pick', query: 'x', allowUserChats: true, allowGroupChats: true },
      { type: 'web_app', text: 'App', url: 'https://example.com/app', style: 'success' }]
  ]))
  const [first, second, third, fourth] = markup.rows.map(row => row.buttons)
  assert.equal(markup._, 'replyInlineMarkup')
  assert.equal(first[0].style.bgPrimary, true)
  assert.equal(first[1].style.bgDanger, true)
  assert.equal(String(first[1].style.icon), '5368324170671202286')
  assert.equal(second[0].type._, 'inlineButtonTypeCopy')
  assert.equal(second[0].type.copyText, 'secret code')
  assert.equal(second[1].type._, 'inlineButtonTypeDisabled')
  assert.equal(third[0].type._, 'inlineButtonTypeSwitchInline')
  assert.equal(third[0].type.query, 'q')
  assert.ok(!third[0].type.samePeer)
  assert.equal(third[1].type.samePeer, true)
  assert.deepEqual(fourth[0].type.peerTypes.map(type => type._),
    ['inlineQueryPeerTypePM', 'inlineQueryPeerTypeChat', 'inlineQueryPeerTypeMegagroup'])
  assert.equal(fourth[1].type._, 'inlineButtonTypeWebView')
  assert.equal(fourth[1].style.bgSuccess, true)
})

test('a keyboard button with a link style, an unknown type or a foreign field is rejected', () => {
  for (const button of [
    { type: 'callback', data: 'x', text: 'a', style: 'link' },
    { type: 'copy_text', text: 'a', copyText: 'x', url: 'https://example.com' },
    { type: 'pay', text: 'a' },
    { type: 'copy_text', text: 'a', copyText: 'x'.repeat(257) },
    { type: 'callback', text: 'a', data: 'x', iconCustomEmojiId: 'abc' },
    { type: 'switch_inline_query_chosen_chat', text: 'a', query: 'x' },
    { type: 'web_app', text: 'a', url: 'http://example.com' }
  ]) assert.throws(() => inlineButtons([[button]]), undefined, JSON.stringify(button))
})

const summary = raw => {
  const { publish, events } = fixture()
  publish(make({ message: '', ...raw }), 'telegram')
  return events[0].data.message
}
const doc = (attributes, mimeType = 'application/octet-stream') => ({ _: 'messageMediaDocument',
  document: { _: 'document', id: 1n, accessHash: 2n, fileReference: Uint8Array.of(1), date: 1, mimeType, size: 10, dcId: 2, attributes } })

test('a summary names the media type and the place without the full payload', () => {
  assert.deepEqual(summary({ media: { _: 'messageMediaPhoto', photo: { _: 'photo' } } }).media, { type: 'photo' })
  assert.deepEqual(summary({ media: doc([{ _: 'documentAttributeFilename', fileName: 'report.pdf' }]) }).media,
    { type: 'document', fileName: 'report.pdf' })
  assert.deepEqual(summary({ media: doc([{ _: 'documentAttributeVideo', roundMessage: true, duration: 3, w: 1, h: 1 }]) }).media, { type: 'videoNote' })
  assert.deepEqual(summary({ media: doc([{ _: 'documentAttributeVideo', duration: 3, w: 1, h: 1 }]) }).media, { type: 'video' })
  assert.deepEqual(summary({ media: doc([{ _: 'documentAttributeAnimated' }, { _: 'documentAttributeVideo', duration: 3, w: 1, h: 1 }]) }).media, { type: 'animation' })
  assert.deepEqual(summary({ media: doc([{ _: 'documentAttributeAudio', voice: true, duration: 2 }]) }).media, { type: 'voice' })
  assert.deepEqual(summary({ media: doc([{ _: 'documentAttributeAudio', duration: 2, title: 'Song' }, { _: 'documentAttributeFilename', fileName: 'song.mp3' }]) }).media,
    { type: 'audio', fileName: 'song.mp3' })
  assert.deepEqual(summary({ media: doc([{ _: 'documentAttributeSticker', alt: '😀', stickerset: { _: 'inputStickerSetEmpty' } }]) }).media,
    { type: 'sticker', emoji: '😀' })
  const geo = summary({ media: { _: 'messageMediaGeo', geo: { _: 'geoPoint', lat: 41.9, long: 12.5, accessHash: 0n } } })
  assert.deepEqual([geo.media, geo.location], [{ type: 'location' }, { latitude: 41.9, longitude: 12.5 }])
  assert.equal(summary({ media: { _: 'messageMediaGeoLive', geo: { _: 'geoPoint', lat: 1, long: 2, accessHash: 0n }, period: 60 } }).media.type, 'liveLocation')
  const venue = summary({ media: { _: 'messageMediaVenue', geo: { _: 'geoPoint', lat: 3, long: 4, accessHash: 0n }, title: 'Cafe', address: 'Main St', provider: '', venueId: '', venueType: '' } })
  assert.deepEqual([venue.media, venue.location], [{ type: 'venue', title: 'Cafe' }, { latitude: 3, longitude: 4 }])
  const contact = summary({ media: { _: 'messageMediaContact', phoneNumber: '+15550100', firstName: 'Ann', lastName: 'Lee', vcard: '', userId: 77 } })
  assert.deepEqual([contact.media, contact.contact], [{ type: 'contact' }, { name: 'Ann Lee', userId: '77' }])
  assert.ok(!JSON.stringify(contact).includes('5550100'))
  const question = 'Q'.repeat(200)
  assert.deepEqual(summary({ media: { _: 'messageMediaPoll', poll: { _: 'poll', question: { _: 'textWithEntities', text: question, entities: [] }, answers: [] }, results: { _: 'pollResults' } } }).media,
    { type: 'poll', title: 'Q'.repeat(128) })
  assert.equal(summary({ media: { _: 'messageMediaDice', emoticon: '🎲', value: 3 } }).media, undefined)
  assert.equal(summary({}).media, undefined)
})

test('a summary flags buttons, forwards, bot commands and mentions', () => {
  const command = summary({ message: '/start@test_bot hello', entities: [{ _: 'messageEntityBotCommand', offset: 0, length: 15 }] })
  assert.equal(command.command, '/start')
  assert.equal(summary({ message: 'say /start', entities: [{ _: 'messageEntityBotCommand', offset: 4, length: 6 }] }).command, undefined)
  assert.equal(summary({ message: 'hi', mentioned: true }).mentionsBot, true)
  assert.equal(summary({ message: 'hi', fwdFrom: { _: 'messageFwdHeader', date: 1 } }).forwarded, true)
  assert.equal(summary({ message: 'hi', replyMarkup: { _: 'replyInlineMarkup', rows: [{ _: 'keyboardInlineButtonRow', buttons: [
    { _: 'keyboardInlineButton', text: 'a', type: { _: 'inlineButtonTypeCopy', copyText: 'x' } }] }] } }).hasButtons, true)
  assert.equal(summary({ message: 'hi', replyMarkup: { _: 'replyInlineMarkup', rows: [] } }).hasButtons, undefined)
  assert.equal(summary({ message: '', richMessage: { _: 'richMessage', blocks: [{ _: 'pageBlockButtonRow', buttons: [] }], photos: [], documents: [] } }).hasButtons, true)
  const plain = summary({ message: 'hi' })
  for (const key of ['command', 'mentionsBot', 'forwarded', 'hasButtons']) assert.ok(!(key in plain), key)
})

test('an enriched summary still fits the event size and the message.created schema', async () => {
  const { default: Ajv } = await import('ajv')
  const { readFileSync } = await import('node:fs')
  const { features } = JSON.parse(readFileSync(new URL('../bot.json', import.meta.url)))
  const validate = new Ajv({ strict: true, allErrors: true }).compile(features['telegram.message.created'].schema.data)
  const { publish, events } = fixture()
  publish(make({ message: '/report ' + '📎'.repeat(4000), mentioned: true, fwdFrom: { _: 'messageFwdHeader', date: 1 },
    entities: [{ _: 'messageEntityBotCommand', offset: 0, length: 7 }],
    media: { _: 'messageMediaVenue', geo: { _: 'geoPoint', lat: 3, long: 4, accessHash: 0n }, title: 'T'.repeat(300), address: 'A', provider: '', venueId: '', venueType: '' } }), 'telegram')
  const { event, data } = events[0]
  assert.ok(validate(data), JSON.stringify(validate.errors))
  assert.equal(data.message.media.title.length, 128)
  assert.ok(Buffer.byteLength(JSON.stringify({ event, data })) <= 10240)
})
