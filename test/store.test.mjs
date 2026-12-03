import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openHistoryStore } from '../src/store-db.mjs'

const now = Date.parse('2026-12-03T12:00:00Z')
const day = 86_400_000
const bot = 'telegram-bot'
const chat = '-1000000000642'
const otherChat = '898'
const sentAt = new Date(now - 1000).toISOString()
const firstEdit = new Date(now - 500).toISOString()
const secondEdit = new Date(now).toISOString()

function message(messageId, overrides = {}) {
  return { messageId, sentAt, text: 'Новый отчёт', kind: 'text', sender: { type: 'user', id: '765' }, ...overrides }
}

function event(store, item, { chatId = chat, topicId, botAppId = bot, edited = false } = {}) {
  store.ingest(botAppId, { chatId, topicId, message: item }, edited)
}

function search(store, filters = {}) {
  return store.search({ botAppId: bot, ...filters })
}

function fixture(t) {
  const store = openHistoryStore(':memory:', { now: () => now })
  t.after(() => store.close())
  return store
}

test('FTS5 searches normalized words, phrases and suffix prefixes without inventing operators', t => {
  const store = fixture(t)
  event(store, message(1, { text: 'Наш НОВЫЙ отчёт готов сегодня' }))
  event(store, message(2, { text: 'Отчет почти новый, но ожидается завтра' }))
  assert.deepEqual(search(store, { query: 'отчет НОВЫЙ' }).messages.map(x => x.messageId), [2, 1])
  assert.deepEqual(search(store, { query: '"новый отчет" гото*' }).messages.map(x => x.messageId), [1])
  assert.deepEqual(search(store, { query: 'то' }).messages, [])
  assert.deepEqual(search(store, { query: 'новый OR завтра' }).messages, [])
  assert.deepEqual(search(store, { query: 'от*чет' }), { ok: false, code: 'invalid_input' })
  assert.deepEqual(search(store, { query: '"новый' }), { ok: false, code: 'invalid_input' })
})

test('search scopes every page by bot, chat, topic and filters', t => {
  const store = fixture(t)
  event(store, message(1), { topicId: 42 })
  event(store, message(2), { topicId: 42 })
  event(store, message(3), { topicId: 43 })
  event(store, message(4), { chatId: otherChat })
  event(store, message(5), { botAppId: 'other-bot', topicId: 42 })
  assert.deepEqual(search(store, { senderId: '765' }).messages.map(x => x.messageId), [4, 3, 2, 1])
  assert.deepEqual(search(store, { topicId: 42 }), { ok: false, code: 'invalid_input' })
  const scope = { chatId: chat, topicId: 42, limit: 1 }
  const first = search(store, scope)
  assert.equal(first.messages[0].messageId, 2)
  const second = search(store, { ...scope, cursor: first.nextCursor })
  assert.equal(second.messages[0].messageId, 1)
  assert.equal(second.nextCursor, undefined)
  for (const filters of [{ topicId: 43 }, { botAppId: 'other-bot' }, { query: 'отчет' }, { limit: 2 }]) {
    assert.deepEqual(search(store, { ...scope, ...filters, cursor: first.nextCursor }), { ok: false, code: 'invalid_cursor' })
  }
})

test('full reads enrich all ordinary and rich photo messages', t => {
  const store = fixture(t)
  event(store, message(1, { kind: 'media', hasFiles: true }))
  event(store, message(2, { kind: 'rich', text: 'Отчёт', truncated: true }))
  event(store, message(3, { kind: 'rich' }))
  assert.equal(store.due().length, 3)
  for (const job of store.due()) {
    const item = job.messageId === 1 ?
      { kind: 'media', attachments: [{ type: 'document', mimeType: 'image/png' }] } :
      { kind: 'rich', text: 'Отчёт с дополнительным содержимым',
        attachments: job.messageId === 2 ? [{ type: 'photo' }] : [] }
    store.complete(job, { ok: true, message: { chatId: chat, ...message(job.messageId, item) } })
  }
  assert.deepEqual(search(store, { attachmentType: 'image' }).messages.map(x => x.messageId), [2, 1])
  assert.deepEqual(search(store, { kind: 'rich' }).messages.map(x => x.messageId), [3, 2])
  assert.deepEqual(search(store, { query: 'дополнительным', kind: 'rich', attachmentType: 'image' }).messages.map(x => x.messageId), [2])
  assert.equal(Object.hasOwn(search(store).messages[0], 'text'), false)
  assert.deepEqual(store.due(), [])
})

test('late and same-second edits cannot expose stale or conflicting text', t => {
  const store = fixture(t)
  event(store, message(1, { text: 'старое' }))
  const [original] = store.due()
  event(store, message(1, { editedAt: firstEdit, text: 'правка' }), { edited: true })
  event(store, message(1, { text: 'старое' }))
  store.complete(original, { ok: true, message: { chatId: chat, ...message(1, { text: 'старое' }) } })
  assert.equal(search(store, { query: 'правка' }).messages.length, 1)
  assert.equal(search(store, { query: 'старое' }).messages.length, 0)
  const [earlyEdit] = store.due()
  event(store, message(1, { editedAt: firstEdit, text: 'конфликт' }), { edited: true })
  store.complete(earlyEdit, { ok: true, message: { chatId: chat, ...message(1, { editedAt: firstEdit, text: 'правка' }) } })
  assert.deepEqual(search(store).messages, [])
  const [conflict] = store.due()
  store.complete(conflict, { ok: true, message: { chatId: chat, ...message(1, { editedAt: secondEdit, text: 'проверено' }) } })
  assert.equal(search(store, { query: 'проверено' }).messages.length, 1)
})

test('unresolved deletions affect only the source bot global sequence and prevent resurrection', t => {
  const store = fixture(t)
  event(store, message(1))
  event(store, message(1), { chatId: otherChat })
  event(store, message(1), { chatId: otherChat, botAppId: 'other-bot' })
  const before = store.due().find(x => x.chatId === otherChat && x.botAppId === bot)
  assert.deepEqual(store.remove(bot, { messageId: 1 }), { botAppId: bot, chatId: otherChat, messageId: 1 })
  assert.equal(store.remove(bot, { messageId: 2 }), undefined)
  assert.equal(store.remove(bot, { chatId: chat, messageId: 3 }), undefined)
  event(store, message(2), { chatId: otherChat })
  event(store, message(3))
  store.complete(before, { ok: true, message: { chatId: otherChat, ...message(1) } })
  assert.deepEqual(search(store).messages.map(x => x.chatId), [chat])
  assert.equal(search(store, { botAppId: 'other-bot' }).messages.length, 1)
})

test('pending reads survive restart and retention expiry stops them', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'telegram-history-test-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const db = join(directory, 'history.sqlite')
  let time = now
  const open = retentionDays => openHistoryStore(db, { now: () => time, retentionDays })
  let store = open()
  event(store, message(1, { sentAt: new Date(now - 2 * day).toISOString(), text: 'удалить по сроку' }))
  event(store, message(2))
  const [first, second] = store.due()
  store.complete(first, { ok: false, code: 'not_ready' })
  store.complete(second, { ok: false, code: 'not_ready' })
  store.close()
  time += 60_000
  store = open(1)
  try {
    assert.deepEqual(store.due().map(x => x.messageId), [2])
    assert.deepEqual(search(store, { query: 'удалить' }).messages, [])
    assert.deepEqual(search(store, { fromDate: new Date(time).toISOString() }).messages, [])
  } finally { store.close() }
  store = open(30)
  try { assert.deepEqual(search(store).messages.map(x => x.messageId), [2]) }
  finally { store.close() }
})

test('permanent read failures keep the summary without repeatedly calling the bot', t => {
  let time = now
  const store = openHistoryStore(':memory:', { now: () => time })
  t.after(() => store.close())
  for (const id of [1, 2, 3]) event(store, message(id))
  const [denied, invalid, offline] = store.due()
  store.complete(denied, undefined, { message: 'Permission denied' })
  store.complete(invalid, { ok: false, code: 'invalid_input' })
  store.complete(offline, undefined, { message: 'APP is not working' })
  time += 60_000
  assert.deepEqual(store.due().map(job => job.messageId), [3])
  assert.deepEqual(search(store, { query: 'отчет' }).messages.map(x => x.messageId), [3, 2, 1])
})
