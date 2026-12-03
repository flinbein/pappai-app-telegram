import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

const day = 86_400_000
const botId = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value)
const chatId = value => typeof value === 'string' && /^-?[1-9][0-9]{0,15}$/.test(value) &&
  Number.isSafeInteger(Number(value))
const telegramId = value => Number.isInteger(value) && value > 0 && value <= 0x7fffffff
const isGlobal = value => Number(value) > -1_000_000_000_000
const kinds = ['text', 'media', 'rich', 'service', 'unsupported']
const permanentCodes = new Set(['invalid_input', 'telegram_forbidden', 'response_too_large'])
const permanentErrors = new Set([
  'Permission denied', 'Profile access revoked', 'Node not found', 'Method not found', 'Unknown method',
  'Method version mismatch', 'Input does not match schema', 'Method requires a stream'
])
const failure = code => ({ ok: false, code })
const normalize = value => value.normalize('NFC').toLowerCase().replaceAll('ё', 'е')
const words = /[\p{L}\p{N}\p{Co}]+/gu
const queryParts = /"([^"]*)"|([\p{L}\p{N}\p{Co}]+)(\*)?|([*"])/gu

function timestamp(value) {
  if (typeof value !== 'string' || value.length > 40 ||
      !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?$/.test(value)) return
  const date = value.slice(0, 10)
  const parsedDate = Date.parse(date)
  if (!Number.isFinite(parsedDate) || new Date(parsedDate).toISOString().slice(0, 10) !== date) return
  const parsed = Date.parse(value)
  if (Number.isFinite(parsed)) return parsed
}

function ftsQuery(value) {
  const text = normalize(value)
  const terms = []
  for (const match of text.matchAll(queryParts)) {
    const [entire, phrase, word, prefix, invalid] = match
    if (invalid || (prefix && /^[\p{L}\p{N}\p{Co}]/u.test(text.slice(match.index + entire.length)))) return
    if (phrase !== undefined) {
      const parts = phrase.match(words)
      if (!parts || phrase.includes('*')) return
      terms.push('"' + parts.join(' ') + '"')
    } else terms.push('"' + word + '"' + (prefix ?? ''))
  }
  if (terms.length) return terms.join(' AND ')
}

function projection(message) {
  const sent = timestamp(message?.sentAt)
  const edited = timestamp(message?.editedAt)
  if (sent === undefined || !kinds.includes(message?.kind) ||
      (message.editedAt !== undefined && (edited === undefined || edited < sent))) return
  const attachments = Array.isArray(message.attachments) ? message.attachments : []
  return {
    sent, edited: edited ?? null, kind: message.kind,
    sender: chatId(message.sender?.id) ? message.sender.id : null,
    hasFiles: Number(message.hasFiles === true || attachments.length > 0),
    image: Number(attachments.some(item => item?.type === 'photo' ||
      (typeof item?.mimeType === 'string' && /^image\//i.test(item.mimeType)))),
    text: typeof message.text === 'string' ? normalize(message.text) : ''
  }
}

function summarySignature(projection, message, topic) {
  return createHash('sha256').update(JSON.stringify([projection.kind, projection.sender, projection.hasFiles,
    projection.text, message.truncated === true, message.length, topic])).digest('base64url')
}

function searchScope(input) {
  if (!input || !botId(input.botAppId) || (input.chatId !== undefined && !chatId(input.chatId)) ||
      (input.topicId !== undefined && (!input.chatId || !telegramId(input.topicId))) ||
      (input.senderId !== undefined && !chatId(input.senderId)) ||
      (input.kind !== undefined && !kinds.includes(input.kind)) ||
      (input.hasFiles !== undefined && typeof input.hasFiles !== 'boolean') ||
      (input.attachmentType !== undefined && input.attachmentType !== 'image') ||
      (input.cursor !== undefined && (typeof input.cursor !== 'string' || input.cursor.length > 512))) return
  const limit = input.limit ?? 20
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) return
  const from = timestamp(input.fromDate) ?? null
  const to = timestamp(input.toDate) ?? null
  if ((input.fromDate !== undefined && from === null) || (input.toDate !== undefined && to === null) ||
      (from !== null && to !== null && from > to)) return
  if (input.query !== undefined && (typeof input.query !== 'string' || input.query.length > 512)) return
  const match = input.query === undefined ? null : ftsQuery(input.query)
  if (match === undefined) return
  return {
    bot: input.botAppId, chat: input.chatId ?? null, topic: input.topicId ?? null, sender: input.senderId ?? null,
    from, to, kind: input.kind ?? null, files: input.hasFiles === undefined ? null : Number(input.hasFiles),
    image: input.attachmentType === undefined ? null : 1, match, query: input.query ?? null, limit
  }
}

export function parseRetentionDays(value) {
  if (value === undefined || value === '') return 30
  const days = Number(value)
  if (!/^[1-9][0-9]*$/.test(String(value)) || !Number.isSafeInteger(days * day) || days < 1) {
    throw new Error('Retention must be a positive whole number of days.')
  }
  return days
}

export function openHistoryStore(path, { now = Date.now, retentionDays } = {}) {
  const retention = parseRetentionDays(retentionDays) * day
  const db = new DatabaseSync(path)
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA secure_delete = ON;
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY,
      bot TEXT NOT NULL, chat TEXT NOT NULL, message_id INTEGER NOT NULL, topic INTEGER,
      sent INTEGER NOT NULL, edited INTEGER, revision INTEGER NOT NULL, sender TEXT, kind TEXT NOT NULL,
      has_files INTEGER NOT NULL, image INTEGER NOT NULL, signature TEXT, conflict INTEGER NOT NULL,
      job TEXT, due INTEGER, attempts INTEGER NOT NULL DEFAULT 0,
      UNIQUE(bot, chat, message_id)
    );
    CREATE INDEX IF NOT EXISTS messages_search ON messages(bot, sent DESC, message_id DESC, chat DESC);
    CREATE INDEX IF NOT EXISTS messages_lookup_delete ON messages(bot, message_id);
    CREATE INDEX IF NOT EXISTS messages_expiry ON messages(sent);
    CREATE INDEX IF NOT EXISTS messages_pending ON messages(due) WHERE job IS NOT NULL;
    CREATE VIRTUAL TABLE IF NOT EXISTS message_text USING fts5(body, tokenize='unicode61 remove_diacritics 0');
    INSERT INTO message_text(message_text, rank) VALUES('secure-delete', 1);
    CREATE TRIGGER IF NOT EXISTS delete_message_text AFTER DELETE ON messages BEGIN
      DELETE FROM message_text WHERE rowid = old.id;
    END;
    CREATE TABLE IF NOT EXISTS deletions (
      bot TEXT NOT NULL, chat TEXT NOT NULL, message_id INTEGER NOT NULL, expires INTEGER NOT NULL,
      PRIMARY KEY(bot, chat, message_id)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS deletions_expiry ON deletions(expires);
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
  `)
  db.prepare("INSERT OR IGNORE INTO settings VALUES ('cursor_key', ?)").run(randomBytes(32).toString('base64url'))
  const cursorKey = Buffer.from(db.prepare("SELECT value FROM settings WHERE key = 'cursor_key'").get().value, 'base64url')
  const find = db.prepare('SELECT * FROM messages WHERE bot = ? AND chat = ? AND message_id = ?')
  const removeText = db.prepare('DELETE FROM message_text WHERE rowid = ?')
  const insertText = db.prepare('INSERT INTO message_text(rowid, body) VALUES (?, ?)')
  let nextPurge = -Infinity

  function transact(work) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = work()
      db.exec('COMMIT')
      return result
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  function purge(time) {
    if (time < nextPurge) return
    transact(() => {
      db.prepare('DELETE FROM messages WHERE sent <= ?').run(time - retention)
      db.prepare('DELETE FROM deletions WHERE expires <= ?').run(time)
    })
    nextPurge = time + 60_000
  }

  function updateText(id, text) {
    removeText.run(id)
    if (text) insertText.run(id, text)
  }

  function ingest(bot, data, isEdit = false) {
    const { chat, topic, messageId } = { chat: data?.chatId, topic: data?.topicId ?? null, messageId: data?.message?.messageId }
    const incoming = projection(data?.message)
    const time = now()
    if (!botId(bot) || !chatId(chat) || !telegramId(messageId) || (topic !== null && !telegramId(topic)) ||
        !incoming || incoming.sent <= time - retention) return
    purge(time)
    transact(() => {
      const deleted = db.prepare('SELECT 1 FROM deletions WHERE bot = ? AND message_id = ? AND expires > ? AND chat IN (?, ?)').get(
        bot, messageId, time, chat, isGlobal(chat) ? '' : chat)
      if (deleted) return
      const previous = find.get(bot, chat, messageId)
      if (previous && (previous.sent !== incoming.sent ||
          (previous.topic !== null && topic !== null && previous.topic !== topic))) return
      const confirmedTopic = topic ?? previous?.topic ?? null
      const signature = summarySignature(incoming, data.message, confirmedTopic)
      const revision = incoming.edited ?? (isEdit ? incoming.sent : -1)
      const job = randomUUID()
      if (!previous) {
        const { lastInsertRowid: id } = db.prepare(`
          INSERT INTO messages(bot, chat, message_id, topic, sent, edited, revision, sender, kind,
            has_files, image, signature, conflict, job, due)
          VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
        `).run(bot, chat, messageId, confirmedTopic, incoming.sent, incoming.edited, revision,
          incoming.sender, incoming.kind, incoming.hasFiles, incoming.image, signature, job, time)
        updateText(id, incoming.text)
      } else if (revision > previous.revision) {
        db.prepare(`UPDATE messages SET topic = ?, edited = ?, revision = ?, sender = ?, kind = ?, has_files = ?,
          image = ?, signature = ?, conflict = 0, job = ?, due = ?, attempts = 0 WHERE id = ?`).run(
          confirmedTopic, incoming.edited, revision, incoming.sender, incoming.kind, incoming.hasFiles,
          incoming.image, signature, job, time, previous.id)
        updateText(previous.id, incoming.text)
      } else {
        const conflict = revision === previous.revision && previous.signature !== signature
        db.prepare(`UPDATE messages SET topic = ?, conflict = MAX(conflict, ?), job = ?, due = ?, attempts = 0
          WHERE id = ?`).run(confirmedTopic, Number(conflict), job, time, previous.id)
        if (conflict) removeText.run(previous.id)
      }
    })
  }

  function remove(bot, data) {
    const { chatId: chat, messageId } = data ?? {}
    if (!botId(bot) || !telegramId(messageId) || (chat !== undefined && !chatId(chat))) return
    const time = now()
    purge(time)
    return transact(() => {
      const expires = Math.min(Number.MAX_SAFE_INTEGER, time + Math.max(retention, 30 * day))
      db.prepare(`INSERT INTO deletions VALUES (?, ?, ?, ?) ON CONFLICT(bot, chat, message_id)
        DO UPDATE SET expires = MAX(expires, excluded.expires)`).run(bot, chat ?? '', messageId, expires)
      if (chat !== undefined) {
        db.prepare('DELETE FROM messages WHERE bot = ? AND chat = ? AND message_id = ?').run(bot, chat, messageId)
        return
      }
      const matches = db.prepare(`SELECT chat, topic FROM messages WHERE bot = ? AND message_id = ?
        AND sent > ? AND CAST(chat AS INTEGER) > -1000000000000`).all(bot, messageId, time - retention)
      db.prepare(`DELETE FROM messages WHERE bot = ? AND message_id = ? AND CAST(chat AS INTEGER) > -1000000000000`)
        .run(bot, messageId)
      if (matches.length === 1) {
        const [match] = matches
        return { botAppId: bot, chatId: match.chat, messageId, ...(match.topic !== null && { topicId: match.topic }) }
      }
    })
  }

  function due(limit = 32) {
    const time = now()
    purge(time)
    return db.prepare(`SELECT bot, chat, message_id, topic, job FROM messages WHERE job IS NOT NULL AND due <= ?
      AND sent > ? ORDER BY due, id LIMIT ?`).all(time, time - retention, limit).map(row => ({
      botAppId: row.bot, chatId: row.chat, messageId: row.message_id, job: row.job,
      ...(row.topic !== null && { topicId: row.topic })
    }))
  }

  function complete(job, result, error) {
    const time = now()
    purge(time)
    transact(() => {
      const row = find.get(job.botAppId, job.chatId, job.messageId)
      if (!row || row.job !== job.job || row.sent <= time - retention) return
      if (permanentErrors.has(error?.message) || (result?.ok === false && permanentCodes.has(result.code))) {
        db.prepare('UPDATE messages SET job = NULL, due = NULL, attempts = 0 WHERE id = ?').run(row.id)
        return
      }
      const message = result?.ok === true ? result.message : undefined
      const full = projection(message)
      const incomingTopic = message?.topicId ?? null
      if (!full || full.sent !== row.sent || message.chatId !== row.chat || message.messageId !== row.message_id ||
          (incomingTopic !== null && !telegramId(incomingTopic)) ||
          (row.topic !== null && row.topic !== incomingTopic) ||
          (row.edited !== null && (full.edited === null || full.edited < row.edited))) {
        const rateLimit = Number.isSafeInteger(result?.retryAfterSeconds) ?
          Math.max(0, Math.min(Number.MAX_SAFE_INTEGER - time, result.retryAfterSeconds * 1000)) : 0
        const delay = Math.max(rateLimit, Math.min(300_000, 5000 * 2 ** Math.min(row.attempts, 6)))
        db.prepare('UPDATE messages SET due = ?, attempts = attempts + 1 WHERE id = ?').run(time + delay, row.id)
        return
      }
      const revision = Math.max(row.revision, full.edited ?? -1)
      const signature = revision > row.revision ? null : row.signature
      db.prepare(`UPDATE messages SET topic = ?, edited = ?, revision = ?, sender = ?, kind = ?, has_files = ?,
        image = ?, signature = ?, conflict = 0, job = NULL, due = NULL, attempts = 0 WHERE id = ?`).run(
        incomingTopic, full.edited, revision, full.sender, full.kind, full.hasFiles, full.image, signature, row.id)
      updateText(row.id, full.text)
    })
  }

  function sign(scope, payload) {
    return createHmac('sha256', cursorKey).update(JSON.stringify(scope)).update('.').update(payload).digest()
  }

  function nextPage(input, scope) {
    if (input.cursor === undefined) return null
    const match = /^([a-zA-Z0-9_-]+)\.([a-zA-Z0-9_-]{43})$/.exec(input.cursor)
    if (!match) return
    const digest = Buffer.from(match[2], 'base64url')
    if (digest.length !== 32 || !timingSafeEqual(digest, sign(scope, match[1]))) return
    return JSON.parse(Buffer.from(match[1], 'base64url').toString('utf8'))
  }

  function search(input) {
    const scope = searchScope(input)
    if (!scope) return failure('invalid_input')
    const page = nextPage(input, scope)
    if (page === undefined) return failure('invalid_cursor')
    const time = now()
    purge(time)
    const clauses = ['m.bot = ?', 'm.sent > ?', 'm.conflict = 0']
    const params = [scope.bot, time - retention]
    for (const [column, value] of [['chat', scope.chat], ['topic', scope.topic], ['sender', scope.sender],
      ['kind', scope.kind], ['has_files', scope.files], ['image', scope.image]]) {
      if (value !== null) {
        clauses.push('m.' + column + ' = ?')
        params.push(value)
      }
    }
    if (scope.from !== null) { clauses.push('m.sent >= ?'); params.push(scope.from) }
    if (scope.to !== null) { clauses.push('m.sent < ?'); params.push(scope.to) }
    if (scope.match !== null) { clauses.push('message_text MATCH ?'); params.push(scope.match) }
    if (page) { clauses.push('(m.sent, m.message_id, m.chat) < (?, ?, ?)'); params.push(...page) }
    const join = scope.match === null ? '' : 'JOIN message_text ON message_text.rowid = m.id'
    const rows = db.prepare(`SELECT m.* FROM messages m ${join} WHERE ${clauses.join(' AND ')}
      ORDER BY m.sent DESC, m.message_id DESC, m.chat DESC LIMIT ?`).all(...params, scope.limit + 1)
    const extra = rows.length > scope.limit
    if (extra) rows.pop()
    const messages = rows.map(row => ({
      botAppId: row.bot, chatId: row.chat, messageId: row.message_id, ...(row.topic !== null && { topicId: row.topic }),
      sentAt: new Date(row.sent).toISOString(), ...(row.edited !== null && { editedAt: new Date(row.edited).toISOString() }),
      ...(row.sender !== null && { senderId: row.sender }), kind: row.kind,
      hasFiles: Boolean(row.has_files), attachmentTypes: row.image ? ['image'] : []
    }))
    if (!extra) return { ok: true, messages }
    const last = rows.at(-1)
    const payload = Buffer.from(JSON.stringify([last.sent, last.message_id, last.chat])).toString('base64url')
    return { ok: true, messages, nextCursor: payload + '.' + sign(scope, payload).toString('base64url') }
  }

  purge(now())
  return { ingest, remove, due, complete, search, close: () => db.close() }
}
