import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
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
  assert.equal(owners.lookup('-100', 5), 'widget')
  assert.equal(owners.lookup('-100', 7), 'album')
  assert.equal(owners.lookup('-200', 5), undefined)
  clock.now += ownerRetentionMs
  assert.equal(owners.lookup('-100', 5), undefined)
  owners.prune()
  clock.now -= ownerRetentionMs
  assert.equal(owners.lookup('-100', 5), undefined)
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
