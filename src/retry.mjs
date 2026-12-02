import { createHash, randomBytes } from 'node:crypto'
import Long from 'long'

const validKey = key => typeof key === 'string' && key.length > 0 && key.length <= 255

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object') {
    if (value instanceof Uint8Array) return { bytes: Buffer.from(value).toString('base64') }
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]))
  }
  return value
}

export function randomId(botId, operation, address, context, payload) {
  const { retryOfCallId, idempotencyKey } = address
  if ((retryOfCallId !== undefined && !validKey(retryOfCallId)) ||
      (idempotencyKey !== undefined && !validKey(idempotencyKey)) ||
      (retryOfCallId !== undefined && idempotencyKey !== undefined)) throw Error('Invalid retry key')
  const callId = retryOfCallId ?? context?.callId
  let bytes
  if (idempotencyKey === undefined && callId === undefined) {
    bytes = randomBytes(8)
  } else {
    if (!context?.appId || !context.callerId || !botId) throw Error('Retry identity unavailable')
    bytes = createHash('sha256').update(JSON.stringify([
      'pappai-telegram-random-id-v1', context.appId, botId, context.callerId, operation,
      address.chatId, address.topicId ?? null, address.replyToMessageId ?? null,
      idempotencyKey === undefined ? ['callId', callId] : ['key', idempotencyKey],
      canonical(payload)
    ])).digest()
  }
  const value = Long.fromBits(bytes.readInt32LE(0), bytes.readInt32LE(4))
  return value.isZero() ? Long.ONE : value
}
