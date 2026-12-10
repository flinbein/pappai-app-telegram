import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { parseRetentionDays } from './store-db.mjs'

export function openActionsStore(path, { now = Date.now, retentionDays } = {}) {
  const retention = parseRetentionDays(retentionDays) * 86_400_000
  const db = new DatabaseSync(path)
  db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS action_messages (
      bot TEXT NOT NULL, chat TEXT NOT NULL, message INTEGER NOT NULL,
      owner TEXT NOT NULL, topic INTEGER, sent INTEGER NOT NULL, config TEXT NOT NULL,
      closed TEXT NOT NULL DEFAULT '[]', retired TEXT NOT NULL DEFAULT '[]', editing INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (bot, chat, message)
    );
    CREATE INDEX IF NOT EXISTS action_message_age ON action_messages(sent);
    CREATE TABLE IF NOT EXISTS action_presses (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, bot TEXT NOT NULL, chat TEXT NOT NULL, message INTEGER NOT NULL,
      callback_id TEXT NOT NULL, data TEXT NOT NULL,
      UNIQUE (bot, chat, message, callback_id),
      FOREIGN KEY (bot, chat, message) REFERENCES action_messages(bot, chat, message) ON DELETE CASCADE
    );
  `)
  const identify = ({ botAppId, chatId, messageId }) => [botAppId, chatId, messageId]
  const find = db.prepare('SELECT * FROM action_messages WHERE bot = ? AND chat = ? AND message = ? AND sent > ?')
  const insertMessage = db.prepare(`INSERT OR IGNORE INTO action_messages
    (bot, chat, message, owner, topic, sent, config) VALUES (?, ?, ?, ?, ?, ?, ?)`)
  const editMessage = db.prepare('UPDATE action_messages SET config = ?, editing = 0 WHERE bot = ? AND chat = ? AND message = ?')
  const setEditing = db.prepare('UPDATE action_messages SET editing = ? WHERE bot = ? AND chat = ? AND message = ?')
  const ageOut = db.prepare('DELETE FROM action_messages WHERE sent <= ?')
  const insertPress = db.prepare(`INSERT OR IGNORE INTO action_presses
    (bot, chat, message, callback_id, data) VALUES (?, ?, ?, ?, ?)`)
  const closeGroup = db.prepare(`UPDATE action_messages SET closed = ?, retired = ?
    WHERE bot = ? AND chat = ? AND message = ?`)
  const list = db.prepare(`SELECT seq, data FROM action_presses WHERE bot = ? AND chat = ? AND message = ?
    AND seq > ? ORDER BY seq LIMIT ?`)
  function get(address) {
    const row = find.get(...identify(address), now() - retention)
    if (!row || (address.topicId !== undefined && address.topicId !== row.topic)) return
    return { owner: row.owner, topicId: row.topic ?? undefined, editing: Boolean(row.editing), config: JSON.parse(row.config),
      closed: JSON.parse(row.closed), retired: JSON.parse(row.retired) }
  }
  function accept(address, message, query, rule) {
    const { callbackId, queryKey, data: callback, userId, receivedAt } = query
    const { groupId, payload } = rule
    const data = {
      ...address, routeKey: message.config.routeKey, callback, userId, pressedAt: receivedAt, eventId: randomUUID(),
      ...(groupId !== undefined && { groupId }), ...(payload !== undefined && { payload })
    }
    const callbacks = groupId === undefined ? [] : Object.entries(message.config.callbacks)
      .filter(([, value]) => value.groupId === groupId).map(([key]) => key)
    db.exec('BEGIN IMMEDIATE')
    try {
      const { changes } = insertPress.run(...identify(address), queryKey ?? callbackId, JSON.stringify(data))
      if (changes && groupId !== undefined) {
        closeGroup.run(JSON.stringify([...message.closed, groupId]),
          JSON.stringify([...new Set([...message.retired, ...callbacks])]), ...identify(address))
      }
      db.exec('COMMIT')
      if (changes) return { data, callbacks }
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  return {
    get, accept,
    add(address, owner, sent, config) {
      insertMessage.run(...identify(address), owner, address.topicId ?? null, sent, JSON.stringify(config))
    },
    setEditing(address, value) { setEditing.run(Number(value), ...identify(address)) },
    edit(address, config) { editMessage.run(JSON.stringify(config), ...identify(address)) },
    list(address, after, limit) {
      const rows = list.all(...identify(address), after, limit + 1)
      const more = rows.length > limit
      if (more) rows.pop()
      return { presses: rows.map(row => JSON.parse(row.data)), ...(more && { nextCursor: rows.at(-1).seq }) }
    },
    prune() { ageOut.run(now() - retention) },
    close() { db.close() }
  }
}
