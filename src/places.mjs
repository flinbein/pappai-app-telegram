// Locations, live locations, venues and contacts. Telegram sends them only as ordinary messages, not inside rich ones.
const fail = code => ({ ok: false, code })
const number = (value, min, max) => typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max
const integer = (value, min, max) => Number.isInteger(value) && value >= min && value <= max
const text = (value, max) => typeof value === 'string' && value.length > 0 && [...value].length <= max && !value.includes('\0')
const optional = (value, check) => value === undefined || check(value)
// Telegram treats this period as a live location without an end.
const foreverPeriod = 0x7fffffff

function geoPoint({ latitude, longitude, horizontalAccuracy }) {
  if (!number(latitude, -90, 90) || !number(longitude, -180, 180) ||
      !optional(horizontalAccuracy, value => integer(value, 0, 1500))) throw Error()
  return { _: 'inputGeoPoint', lat: latitude, long: longitude, ...(horizontalAccuracy !== undefined && { accuracyRadius: horizontalAccuracy }) }
}

function locationMedia(data) {
  const { livePeriod, heading, proximityAlertRadius } = data
  if (!optional(livePeriod, value => integer(value, 60, 86400) || value === foreverPeriod) ||
      !optional(heading, value => integer(value, 1, 360)) ||
      !optional(proximityAlertRadius, value => integer(value, 1, 100000)) ||
      (livePeriod === undefined && (heading !== undefined || proximityAlertRadius !== undefined))) throw Error()
  if (livePeriod === undefined) return { _: 'inputMediaGeoPoint', geoPoint: geoPoint(data) }
  return { _: 'inputMediaGeoLive', geoPoint: geoPoint(data), period: livePeriod,
    ...(heading !== undefined && { heading }), ...(proximityAlertRadius !== undefined && { proximityNotificationRadius: proximityAlertRadius }) }
}

function venueMedia(data) {
  const { title, address, provider, venueId, venueType } = data
  if (!text(title, 256) || !text(address, 256) || ![provider, venueId, venueType].every(value => optional(value, item => text(item, 256)))) {
    throw Error()
  }
  return { _: 'inputMediaVenue', geoPoint: geoPoint({ latitude: data.latitude, longitude: data.longitude }), title, address,
    provider: provider ?? '', venueId: venueId ?? '', venueType: venueType ?? '' }
}

function contactMedia({ phoneNumber, firstName, lastName, vcard }) {
  if (!text(phoneNumber, 64) || !text(firstName, 64) || !optional(lastName, value => text(value, 64)) ||
      !optional(vcard, value => typeof value === 'string' && Buffer.byteLength(value) <= 2048)) throw Error()
  return { _: 'inputMediaContact', phoneNumber, firstName, lastName: lastName ?? '', vcard: vcard ?? '' }
}

export function createPlaceMethods(client, { prepareSend, completeSend, randomId, formatButtons, telegramFailure }) {
  async function send(operation, build, data, context) {
    let media, replyMarkup
    try {
      media = build(data)
      replyMarkup = formatButtons(data.buttons)
    } catch {
      return fail('invalid_input')
    }
    const destination = await prepareSend(data)
    if (!destination.ok) return destination
    let id
    try {
      id = randomId(operation, { ...data, topicId: destination.topicId }, context, { media, replyMarkup })
    } catch {
      return fail('invalid_input')
    }
    try {
      const message = await client.sendMedia(destination.chat, media, {
        ...destination.options, replyMarkup, randomId: id, abortSignal: AbortSignal.timeout(20_000)
      })
      return await completeSend(data, message, destination.topicId)
    } catch (error) {
      return telegramFailure(error, 'outcome_unknown')
    }
  }
  return {
    sendLocation: (data, context) => send('sendLocation', locationMedia, data, context),
    sendVenue: (data, context) => send('sendVenue', venueMedia, data, context),
    sendContact: (data, context) => send('sendContact', contactMedia, data, context)
  }
}
