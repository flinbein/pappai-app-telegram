import assert from 'node:assert/strict'
import test from 'node:test'
import { inlineButtons } from '../src/messages.mjs'
import { createPlaceMethods } from '../src/places.mjs'

const address = { chatId: '-1001234567890', topicId: 31 }
const verified = { ok: true, chat: Number(address.chatId), topicId: 31, options: { threadId: 31 } }
const sent = { ok: true, message: { chatId: address.chatId, messageId: 53 } }
const context = { callId: 'c', callerId: 'caller', appId: 'app' }
const fail = code => ({ ok: false, code })

function methods(inputs, payloads = []) {
  return createPlaceMethods({
    async sendMedia(chat, input, params) {
      assert.equal(chat, verified.chat)
      assert.equal(params.threadId, 31)
      inputs.push({ input, params })
      return 53
    }
  }, {
    prepareSend: async () => verified,
    completeSend: async (_, id, topicId) => { assert.equal(id, 53); assert.equal(topicId, 31); return sent },
    randomId: (operation, data, ctx, payload) => { payloads.push([operation, data.idempotencyKey, payload]); return 'id-' + JSON.stringify(payload) },
    formatButtons: inlineButtons,
    telegramFailure: (_, code) => fail(code)
  })
}

test('a location, a live location, a venue and a contact reach Telegram as the matching media', async () => {
  const inputs = []
  const m = methods(inputs)
  assert.deepEqual(await m.sendLocation({ ...address, latitude: 41.9, longitude: 12.5, horizontalAccuracy: 20 }, context), sent)
  assert.deepEqual(await m.sendLocation({ ...address, latitude: -33.86, longitude: 151.2, livePeriod: 900, heading: 90,
    proximityAlertRadius: 100, buttons: [[{ type: 'callback', text: 'Stop', data: 'stop' }]] }, context), sent)
  assert.deepEqual(await m.sendVenue({ ...address, latitude: 48.85, longitude: 2.29, title: 'Tour Eiffel',
    address: 'Champ de Mars', provider: 'foursquare', venueId: '4adcda', venueType: 'arts' }, context), sent)
  assert.deepEqual(await m.sendContact({ ...address, phoneNumber: '+15550100', firstName: 'Ann', lastName: 'Lee' }, context), sent)
  assert.deepEqual(inputs[0].input, { _: 'inputMediaGeoPoint', geoPoint: { _: 'inputGeoPoint', lat: 41.9, long: 12.5, accuracyRadius: 20 } })
  assert.deepEqual(inputs[1].input, { _: 'inputMediaGeoLive', geoPoint: { _: 'inputGeoPoint', lat: -33.86, long: 151.2 },
    period: 900, heading: 90, proximityNotificationRadius: 100 })
  assert.equal(inputs[1].params.replyMarkup.type, 'inline')
  assert.deepEqual(inputs[2].input, { _: 'inputMediaVenue', geoPoint: { _: 'inputGeoPoint', lat: 48.85, long: 2.29 },
    title: 'Tour Eiffel', address: 'Champ de Mars', provider: 'foursquare', venueId: '4adcda', venueType: 'arts' })
  assert.deepEqual(inputs[3].input, { _: 'inputMediaContact', phoneNumber: '+15550100', firstName: 'Ann', lastName: 'Lee', vcard: '' })
  assert.equal(inputs[3].params.randomId.startsWith('id-'), true)
})

test('out-of-range coordinates and oversized contact fields are rejected before sending', async () => {
  const inputs = []
  const m = methods(inputs)
  for (const data of [{ latitude: 91, longitude: 0 }, { latitude: 0, longitude: -181 }, { latitude: 0, longitude: 0, livePeriod: 30 },
    { latitude: 0, longitude: 0, heading: 0 }, { latitude: '1', longitude: 0 }, { latitude: 0, longitude: 0, horizontalAccuracy: 1501 }]) {
    assert.deepEqual(await m.sendLocation({ ...address, ...data }, context), fail('invalid_input'), JSON.stringify(data))
  }
  assert.deepEqual(await m.sendVenue({ ...address, latitude: 0, longitude: 0, title: '', address: 'x' }, context), fail('invalid_input'))
  assert.deepEqual(await m.sendContact({ ...address, phoneNumber: '+1', firstName: 'x'.repeat(65) }, context), fail('invalid_input'))
  assert.deepEqual(await m.sendContact({ ...address, phoneNumber: '+1', firstName: 'A', vcard: 'v'.repeat(2049) }, context), fail('invalid_input'))
  assert.deepEqual(inputs, [])
})

test('a retried location with the same idempotency key keeps its random id', async () => {
  const inputs = []
  const m = methods(inputs)
  const data = { ...address, latitude: 1, longitude: 2, idempotencyKey: 'k' }
  await m.sendLocation(data, context)
  await m.sendLocation(data, { ...context, callId: 'other' })
  assert.equal(inputs[0].params.randomId, inputs[1].params.randomId)
})
