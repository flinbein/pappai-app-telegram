import assert from 'node:assert/strict'
import test from 'node:test'
import Long from 'long'
import { createInviteMethods } from '../src/invites.mjs'

const group = -1004392927400
const later = Math.floor(Date.now() / 1000) + 3600

function setup(answer) {
  const calls = []
  const client = {
    async resolvePeer() { return { _: 'inputPeerChannel', channelId: 4392927400, accessHash: Long.ZERO } },
    async call(request) {
      calls.push(request)
      return answer(request)
    }
  }
  return { calls, methods: createInviteMethods(client) }
}

test('invite links pass the requested limits', async () => {
  const { calls, methods } = setup(request => ({ _: 'chatInviteExported', link: 'https://t.me/+abc', title: request.title,
    expireDate: request.expireDate, usageLimit: request.usageLimit, requestNeeded: false, adminId: 1, date: 1 }))
  const expiresAt = new Date(later * 1000).toISOString()
  assert.deepEqual(await methods.createInvite({ chatId: String(group), title: 'T', expiresAt, usageLimit: 1 }),
    { ok: true, chatId: String(group), link: 'https://t.me/+abc', title: 'T', expiresAt, usageLimit: 1, requestNeeded: false })
  assert.equal(calls[0]._, 'messages.exportChatInvite')
  assert.equal(calls[0].expireDate, later)
  assert.equal(calls[0].requestNeeded, undefined)
})

test('a join-request link reports requestNeeded', async () => {
  const { calls, methods } = setup(() => ({ _: 'chatInviteExported', link: 'https://t.me/+req', requestNeeded: true }))
  assert.deepEqual(await methods.createInvite({ chatId: String(group), requestNeeded: true }),
    { ok: true, chatId: String(group), link: 'https://t.me/+req', requestNeeded: true })
  assert.equal(calls[0].requestNeeded, true)
})

test('invalid invite requests are rejected before Telegram', async () => {
  const { calls, methods } = setup(() => assert.fail('No Telegram call expected'))
  for (const input of [
    { expiresAt: new Date(Date.now() - 1000).toISOString() }, { expiresAt: 'tomorrow' }, { usageLimit: 0 },
    { usageLimit: 100000 }, { title: 'x'.repeat(33) }, { usageLimit: 5, requestNeeded: true }, { requestNeeded: 'yes' }
  ]) {
    assert.deepEqual(await methods.createInvite({ chatId: String(group), ...input }), { ok: false, code: 'invalid_input' })
  }
  assert.deepEqual(await methods.createInvite({ chatId: 'x' }), { ok: false, code: 'invalid_input' })
  assert.equal(calls.length, 0)
})

test('missing invite rights map to telegram_forbidden', async () => {
  const { methods } = setup(() => { throw Object.assign(Error('x'), { text: 'CHAT_ADMIN_REQUIRED' }) })
  assert.deepEqual(await methods.createInvite({ chatId: String(group) }), { ok: false, code: 'telegram_forbidden' })
})
