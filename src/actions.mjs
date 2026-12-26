import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname, isAbsolute } from 'node:path'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'
import { openActionsStore } from './actions-db.mjs'
import { parseChannelRecord, withProcessRpc } from './process-rpc.mjs'

const namespace = 'telegram.actions.'
const callbackEvent = 'telegram.callback.received'
const pressEvent = namespace + 'pressed'
const listMethod = namespace + 'listPresses'
const writes = new Map(['send', 'sendRich', 'edit', 'editRich'].map(name =>
  [namespace + name, { target: 'telegram.message.' + name, send: name.startsWith('send') }]))
const fail = code => ({ ok: false, code })
const node = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value)
const chat = value => typeof value === 'string' && /^-?[1-9][0-9]{0,15}$/.test(value) && Number.isSafeInteger(Number(value))
const user = value => chat(value) && !value.startsWith('-')
const messageId = value => Number.isInteger(value) && value > 0 && value <= 0x7fffffff
const token = (value, limit) => typeof value === 'string' && value.length > 0 && [...value].length <= limit
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const validTime = value => typeof value === 'string' && Number.isFinite(Date.parse(value))

function validAddress(data, needsMessage) {
  return object(data) && node(data.botAppId) && chat(data.chatId) &&
    (data.topicId === undefined || messageId(data.topicId)) &&
    (needsMessage ? messageId(data.messageId) : data.messageId === undefined)
}

function validConfig(config) {
  if (!object(config) || !token(config.routeKey, 256) || !object(config.callbacks)) return false
  const callbacks = Object.entries(config.callbacks)
  return callbacks.length <= 160 && callbacks.every(([key, rule]) =>
    key.length > 0 && key.isWellFormed() && Buffer.byteLength(key) <= 64 && object(rule) &&
    (rule.groupId === undefined || token(rule.groupId, 128)) &&
    (rule.allowedUserIds === undefined || (Array.isArray(rule.allowedUserIds) && rule.allowedUserIds.every(user))) &&
    (rule.answerText === undefined || (typeof rule.answerText === 'string' && [...rule.answerText].length <= 200)) &&
    (rule.payload === undefined || Buffer.byteLength(JSON.stringify(rule.payload)) <= 6 * 1024))
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical)
  if (!object(value)) return value
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]))
}

function sendKey(record, key, retry, actions) {
  return createHash('sha256').update(JSON.stringify([
    'telegram-actions-send-v1', record.from, key === undefined ? ['call', retry ?? record.id] : ['key', key],
    canonical(actions)
  ])).digest('hex')
}

const addressOf = ({ botAppId, chatId, topicId, messageId }) =>
  ({ botAppId, chatId, messageId, ...(topicId !== undefined && { topicId }) })
const messageLock = ({ botAppId, chatId, messageId }) => JSON.stringify([botAppId, chatId, messageId])

export function createActions({ store, call, publish }) {
  const locks = new Map()
  function serial(address, work) {
    const key = messageLock(address)
    const previous = locks.get(key)
    const current = previous ? previous.catch(() => {}).then(work) : Promise.resolve().then(work)
    locks.set(key, current)
    return current.finally(() => { if (locks.get(key) === current) locks.delete(key) })
  }

  function owned(address, from) {
    const found = store.get(address)
    if (found?.owner === from) return found
  }

  async function disable(address, callbacks) {
    if (!callbacks.length) return
    const { botAppId, ...target } = address
    await call(botAppId, 'telegram.message.disableCallbacks', { ...target, callbacks }, 10_000).catch(() => {})
  }

  async function handle(record) {
    if (!node(record.from)) return fail('invalid_input')
    if (record.method === listMethod) {
      if (!validAddress(record.data, true)) return fail('invalid_input')
      const { after = 0, limit = 20 } = record.data
      if (!Number.isSafeInteger(after) || after < 0 || !Number.isInteger(limit) || limit < 1 || limit > 100) {
        return fail('invalid_input')
      }
      if (!owned(record.data, record.from)) return fail('message_unavailable')
      return { ok: true, ...store.list(record.data, after, limit) }
    }

    const operation = writes.get(record.method)
    if (!operation || !validAddress(record.data, !operation.send)) return fail('invalid_input')
    const { botAppId, actions, ...data } = record.data
    if ((operation.send || actions !== undefined) && !validConfig(actions)) return fail('invalid_input')
    if (Object.values(data.rich?.attachments ?? {}).some(item => item?.source?.type === 'file')) return fail('invalid_input')
    if (operation.send) {
      const { idempotencyKey, retryOfCallId, ...message } = data
      if ((idempotencyKey !== undefined && (!token(idempotencyKey, 255) || retryOfCallId !== undefined)) ||
          (retryOfCallId !== undefined && !token(retryOfCallId, 255))) return fail('invalid_input')
      const result = await call(botAppId, operation.target,
        { ...message, idempotencyKey: sendKey(record, idempotencyKey, retryOfCallId, actions) })
      if (!result?.ok) return result ?? fail('outcome_unknown')
      const address = addressOf({ ...result.message, botAppId })
      if (!validAddress(address, true) || address.chatId !== data.chatId || !validTime(result.message.sentAt) ||
          (data.topicId !== undefined && address.topicId !== data.topicId)) return fail('outcome_unknown')
      store.add(address, record.from, Date.parse(result.message.sentAt), actions)
      return result
    }

    const address = addressOf(record.data)
    return serial(address, async () => {
      const found = owned(address, record.from)
      if (!found) return fail('message_unavailable')
      if (found.editing && actions === undefined) return fail('invalid_input')
      const config = actions ?? found.config
      const { topicId } = found
      store.setEditing(address, true)
      const result = await call(botAppId, operation.target, { ...data, ...(topicId !== undefined && { topicId }) })
      if (!result?.ok) {
        if (result && result.code !== 'outcome_unknown') store.setEditing(address, found.editing)
        return result ?? fail('outcome_unknown')
      }
      store.edit(address, config)
      const closed = Object.entries(config.callbacks).filter(([key, rule]) =>
        found.retired.includes(key) || found.closed.includes(rule.groupId)).map(([key]) => key)
      await disable(addressOf({ ...address, topicId }), closed)
      return result
    })
  }

  async function callback({ from: botAppId, data }) {
    if (!object(data)) return
    const address = addressOf({ ...data, botAppId })
    if (!validAddress(address, true) || !token(data.callbackId, 255) || !user(data.userId) || !validTime(data.receivedAt)) return
    const found = store.get(address)
    if (!found || found.topicId !== address.topicId) return
    const { callbacks } = found.config
    const key = data.data
    const rule = typeof key === 'string' && Object.hasOwn(callbacks, key) ? callbacks[key] : undefined
    const allowed = !found.editing && data.matchesButton === true && rule &&
      !found.closed.includes(rule.groupId) && !found.retired.includes(key) &&
      (rule.allowedUserIds === undefined || rule.allowedUserIds.includes(data.userId))
    const accepted = allowed ? store.accept(address, found, data, rule) : undefined
    const { botAppId: source, ...target } = address
    const answer = { ...target, callbackId: data.callbackId, ...(accepted && rule.answerText && { text: rule.answerText }) }
    const answered = call(source, 'telegram.callback.answer', answer, 5000).catch(() => {})
    if (!accepted) return answered
    await Promise.all([
      answered,
      publish(found.owner, pressEvent, accepted.data).catch(() => {}),
      accepted.callbacks.length && serial(address, () => disable(address, accepted.callbacks))
    ])
  }

  return { handle, callback }
}

export async function runActionsProcess({ store, input, output }) {
  const lines = createInterface({ input, crlfDelay: Infinity })
  const pending = new Map()
  let stopping = false
  let fatal
  const send = record => { if (!stopping) output.write(JSON.stringify(record) + '\n') }
  function request(method, params, timeout) {
    if (stopping || pending.size >= 32) return Promise.reject(Error('Actions RPC unavailable'))
    const id = randomUUID()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(Error('Actions RPC timeout'))
      }, timeout + 1000)
      pending.set(id, { resolve, reject, timer })
      send({ id, method, params })
    })
  }
  const actions = createActions({
    store,
    call: (node, method, data, timeoutMs = 25_000) => request('call', { node, method, input: data }, timeoutMs),
    publish: (to, event, data) => request('publish', { to, event, data }, 5000)
  })
  const stop = () => lines.close()
  const failProcess = error => { if (!stopping) { fatal = error; stop() } }
  function onRecord(record) {
    if (record.kind === 'event') {
      if (record.name === callbackEvent) actions.callback({ event: record.name, from: record.from, data: record.data }).catch(failProcess)
    } else if (record.kind === 'call') {
      actions.handle({ id: record.id, method: record.method, data: record.input, from: record.call.from })
        .then(result => send({ id: record.id, result }), () => send({ id: record.id, result: fail('outcome_unknown') }))
    } else if (record.kind === 'reply') {
      const reply = pending.get(record.id)
      if (!reply) return
      pending.delete(record.id)
      clearTimeout(reply.timer)
      if (Object.hasOwn(record, 'error')) reply.reject(Error('Actions RPC rejected'))
      else reply.resolve(record.result)
    }
  }
  input.once('close', stop)
  lines.on('error', stop)
  store.prune()
  const prune = setInterval(() => {
    try { store.prune() } catch (error) { failProcess(error) }
  }, 60_000)
  await new Promise(resolve => {
    lines.on('line', line => {
      const record = parseChannelRecord(line)
      if (record) onRecord(record)
    })
    lines.once('close', () => { stopping = true; resolve() })
  })
  clearInterval(prune)
  input.off('close', stop)
  for (const { reject, timer } of pending.values()) {
    clearTimeout(timer)
    reject(Error('Actions RPC closed'))
  }
  pending.clear()
  if (fatal) throw fatal
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let store
  try {
    const databasePath = process.env.TELEGRAM_ACTIONS_DATABASE_PATH || '/tmp/pappai-telegram-actions/actions.sqlite'
    if (!isAbsolute(databasePath)) throw Error('Expected an absolute database path')
    process.umask(0o077)
    mkdirSync(dirname(databasePath), { recursive: true, mode: 0o700 })
    store = openActionsStore(databasePath, { retentionDays: process.env.TELEGRAM_ACTIONS_RETENTION_DAYS })
    await withProcessRpc(rpc => runActionsProcess({ store, ...rpc }))
  } catch {
    process.stderr.write('Telegram actions stopped. Check databasePath, retentionDays and the process connection.\n')
    process.exitCode = 1
  } finally {
    store?.close()
  }
}
