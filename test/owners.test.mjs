import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createOwnerPublisher, openOwnerStore, ownerRetentionMs } from '../src/owners.mjs'

function store(t, clock = { now: 1_000_000 }) {
  const directory = mkdtempSync(join(tmpdir(), 'pappai-telegram-owners-'))
  const owners = openOwnerStore(join(directory, 'data', 'owners.sqlite'), { now: () => clock.now })
  t.after(() => { owners.close(); rmSync(directory, { recursive: true, force: true }) })
  return owners
}

test('the owner of a sent message and of each album item is kept until the retention ends', t => {
  const clock = { now: 1_000_000 }
  const owners = store(t, clock)
  owners.recordResult({ ok: true, message: { chatId: '-100', messageId: 5 } }, 'widget')
  owners.recordResult({ ok: true, messages: [{ chatId: '-100', messageId: 6 }, { chatId: '-100', messageId: 7 }] }, 'album')
  owners.recordResult({ ok: false, code: 'outcome_unknown' }, 'nobody')
  assert.deepEqual(owners.lookup('-100', 5), { owner: 'widget' })
  assert.deepEqual(owners.lookup('-100', 7), { owner: 'album' })
  assert.equal(owners.lookup('-200', 5), undefined)
  clock.now += ownerRetentionMs
  assert.equal(owners.lookup('-100', 5), undefined)
  owners.prune()
  clock.now -= ownerRetentionMs
  assert.equal(owners.lookup('-100', 5), undefined)
})

test('a callback on a message sent through a lease reaches the lease as well as its lessor', t => {
  const owners = store(t)
  owners.recordResult({ ok: true, message: { chatId: '-100', messageId: 5 } }, 'user', 'session-lease')
  const published = []
  const publish = createOwnerPublisher((...args) => published.push(args), owners)
  publish('telegram.callback.received', { chatId: '-100', messageId: 5 }, true)
  publish('telegram.message.deleted', { chatId: '-100', messageId: 5 }, true)
  assert.deepEqual(published, [
    ['telegram.callback.received', { chatId: '-100', messageId: 5, owner: 'user' }, true, ['user', 'session-lease']],
    ['telegram.message.deleted', { chatId: '-100', messageId: 5, owner: 'user' }, true, undefined]
  ])
})

test('a callback on an owned message reaches only its owner and other events gain owner fields', t => {
  const owners = store(t)
  owners.record('-100', 5, 'widget')
  const published = []
  const publish = createOwnerPublisher((...args) => published.push(args), owners)
  publish('telegram.callback.received', { chatId: '-100', messageId: 5, data: 'x' }, true)
  publish('telegram.callback.received', { chatId: '-100', messageId: 9, data: 'y' }, true)
  publish('telegram.message.reactionChanged', { chatId: '-100', messageId: 5 }, true)
  publish('telegram.message.edited', { chatId: '-100', message: { messageId: 5 } }, false)
  publish('telegram.message.created', { chatId: '-100', message: { messageId: 10, replyToMessageId: 5 } }, true)
  publish('telegram.message.created', { chatId: '-100', message: { messageId: 11 } }, true)
  assert.deepEqual(published, [
    ['telegram.callback.received', { chatId: '-100', messageId: 5, data: 'x', owner: 'widget' }, true, 'widget'],
    ['telegram.callback.received', { chatId: '-100', messageId: 9, data: 'y' }, true, undefined],
    ['telegram.message.reactionChanged', { chatId: '-100', messageId: 5, owner: 'widget' }, true, undefined],
    ['telegram.message.edited', { chatId: '-100', message: { messageId: 5 }, owner: 'widget' }, false, undefined],
    ['telegram.message.created', { chatId: '-100', message: { messageId: 10, replyToMessageId: 5 }, replyToOwner: 'widget' }, true, undefined],
    ['telegram.message.created', { chatId: '-100', message: { messageId: 11 } }, true, undefined]
  ])
})

test('a registry from before leases were recorded gains the lease column', t => {
  const directory = mkdtempSync(join(tmpdir(), 'pappai-telegram-owners-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const path = join(directory, 'owners.sqlite')
  const old = new DatabaseSync(path)
  old.exec('CREATE TABLE owners (chat TEXT NOT NULL, message INTEGER NOT NULL, owner TEXT NOT NULL, sent INTEGER NOT NULL, PRIMARY KEY (chat, message))')
  old.prepare('INSERT INTO owners VALUES (?, ?, ?, ?)').run('-100', 1, 'before', 1_000_000)
  old.close()
  const owners = openOwnerStore(path, { now: () => 1_000_001 })
  try {
    owners.record('-100', 2, 'user', 'lease')
    assert.deepEqual(owners.lookup('-100', 1), { owner: 'before' })
    assert.deepEqual(owners.lookup('-100', 2), { owner: 'user', lease: 'lease' })
  } finally {
    owners.close()
  }
})

test('the tag of a sent message is kept and reaches events about it', t => {
  const owners = store(t)
  owners.recordResult({ ok: true, message: { chatId: '-1', messageId: 5 } }, 'node-a', 'lease-1', 'agent-7')
  assert.deepEqual(owners.lookup('-1', 5), { owner: 'node-a', lease: 'lease-1', tag: 'agent-7' })
  const published = []
  const publish = createOwnerPublisher((...args) => published.push(args), owners)
  publish('telegram.message.reactionChanged', { chatId: '-1', messageId: 5 }, true)
  publish('telegram.message.created', { chatId: '-1', message: { messageId: 6, replyToMessageId: 5 } }, true)
  assert.equal(published[0][1].tag, 'agent-7')
  assert.equal(published[1][1].replyToOwner, 'node-a')
  assert.equal(published[1][1].replyToTag, 'agent-7')
})

test('an invalid tag is not stored', t => {
  const owners = store(t)
  for (const [index, tag] of ['', 'a b', 'x'.repeat(65), 42].entries()) {
    owners.record('-1', index + 1, 'node-a', undefined, tag)
    assert.deepEqual(owners.lookup('-1', index + 1), { owner: 'node-a' })
  }
})

test('a registry from before tags were recorded gains the tag column', t => {
  const directory = mkdtempSync(join(tmpdir(), 'pappai-telegram-owners-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const path = join(directory, 'owners.sqlite')
  const old = new DatabaseSync(path)
  old.exec('CREATE TABLE owners (chat TEXT NOT NULL, message INTEGER NOT NULL, owner TEXT NOT NULL, lease TEXT, sent INTEGER NOT NULL, PRIMARY KEY (chat, message))')
  old.prepare('INSERT INTO owners VALUES (?, ?, ?, ?, ?)').run('-100', 1, 'before', null, 1_000_000)
  old.close()
  const owners = openOwnerStore(path, { now: () => 1_000_001 })
  try {
    owners.record('-100', 2, 'user', null, 'agent:1')
    assert.deepEqual(owners.lookup('-100', 1), { owner: 'before' })
    assert.deepEqual(owners.lookup('-100', 2), { owner: 'user', tag: 'agent:1' })
  } finally {
    owners.close()
  }
})
