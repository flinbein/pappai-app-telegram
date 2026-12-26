import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

// Which pappai node sent each bot message. Events about a message carry its owner, and callbacks reach only the owner,
// so an APP such as a widget can subscribe to its own messages without receiving every event of the chat.
export const ownerRetentionMs = 30 * 86_400_000
const ownedEvents = new Set([
  'telegram.callback.received', 'telegram.message.reactionChanged', 'telegram.message.reactionCountsChanged',
  'telegram.message.deleted', 'telegram.message.edited', 'telegram.message.pinChanged'
])

export function openOwnerStore(path, { now = Date.now } = {}) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(path)
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS owners (
      chat TEXT NOT NULL, message INTEGER NOT NULL, owner TEXT NOT NULL, sent INTEGER NOT NULL,
      PRIMARY KEY (chat, message)
    );
    CREATE INDEX IF NOT EXISTS owner_age ON owners(sent);
  `)
  const put = db.prepare('INSERT OR REPLACE INTO owners (chat, message, owner, sent) VALUES (?, ?, ?, ?)')
  const get = db.prepare('SELECT owner FROM owners WHERE chat = ? AND message = ? AND sent > ?')
  const prune = db.prepare('DELETE FROM owners WHERE sent <= ?')
  return {
    record(chatId, messageId, owner) {
      if (typeof chatId === 'string' && Number.isSafeInteger(messageId) && typeof owner === 'string' && owner)
        put.run(chatId, messageId, owner, now())
    },
    // The messages of a send result: {message} or {messages: [...]}.
    recordResult(result, owner) {
      if (!result?.ok) return
      for (const message of result.messages ?? (result.message ? [result.message] : []))
        this.record(message?.chatId, message?.messageId, owner)
    },
    lookup(chatId, messageId) {
      if (typeof chatId !== 'string' || !Number.isSafeInteger(messageId)) return undefined
      return get.get(chatId, messageId, now() - ownerRetentionMs)?.owner
    },
    prune() { prune.run(now() - ownerRetentionMs) },
    close() { db.close() }
  }
}

// Adds owner fields to events about a known message. A callback with a known owner is published only to that owner;
// other events stay visible to every subscriber that may receive them.
export function createOwnerPublisher(publish, owners) {
  return (event, data, acknowledge, to) => {
    if (owners && data && typeof data === 'object') {
      if (ownedEvents.has(event)) {
        const owner = owners.lookup(data.chatId, data.messageId ?? data.message?.messageId)
        if (owner) {
          data = { ...data, owner }
          if (event === 'telegram.callback.received' && to === undefined) to = owner
        }
      } else if (event === 'telegram.message.created') {
        const replyTo = data.message?.replyToMessageId
        const owner = replyTo === undefined ? undefined : owners.lookup(data.chatId, replyTo)
        if (owner) data = { ...data, replyToOwner: owner }
      }
    }
    return publish(event, data, acknowledge, to)
  }
}
