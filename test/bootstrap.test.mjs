import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { createSessionStore, issueSession, parseSession, readBounded } from '../src/bootstrap.mjs'

const packet = { apiId: 123, botId: '42', session: 'mock-session' }

test('a session is emitted only after closing the authenticated PFS client', async () => {
  const calls = []
  const result = await issueSession({ apiId: '123', apiHash: 'secret-hash', caller: 'bot-app',
    token: '42:secret-token' }, options => {
    assert.equal(options.usePfs, true)
    assert.equal(options.apiId, 123)
    return {
      async signInBot(token) { assert.equal(token, '42:secret-token'); calls.push('login'); return { id: 42, isBot: true } },
      async exportSession() { calls.push('export'); return packet.session },
      async destroy() { calls.push('close') }
    }
  })
  assert.deepEqual(result, packet)
  assert.deepEqual(calls, ['login', 'export', 'close'])
})

test('login failures close the client and malformed responses are rejected', async () => {
  let closed = false
  await assert.rejects(issueSession({ apiId: '123', apiHash: 'hash', caller: 'bot-app', token: '42:token' }, () => ({
    async signInBot() { throw new Error('RPC failed') },
    async destroy() { closed = true }
  })))
  assert.equal(closed, true)
  assert.throws(() => parseSession({ ...packet, apiHash: 'unexpected' }))
  assert.throws(() => parseSession({ ...packet, botId: 42 }))
})

test('reads byte limits without corrupting split UTF-8', async () => {
  const bytes = Buffer.from('📎')
  assert.equal((await readBounded(Readable.from([bytes.subarray(0, 2), bytes.subarray(2)]), 4)).toString(), '📎')
  await assert.rejects(readBounded(Readable.from([bytes]), 3), /limit/i)
})

test('the private store replaces the session and preserves its identity on revocation', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'telegram-bootstrap-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const store = createSessionStore(join(directory, 'private'))
  assert.equal(await store.load(), null)
  await store.save({ ...packet, revoked: false })
  assert.deepEqual(await createSessionStore(join(directory, 'private')).load(), { ...packet, revoked: false })
  await store.save({ ...packet, revoked: true })
  assert.equal((await store.load()).revoked, true)
  const path = join(directory, 'private', 'session.json')
  assert.equal(JSON.parse(await readFile(path, 'utf8')).botId, '42')
  if (process.platform !== 'win32') assert.equal((await stat(path)).mode & 0o777, 0o600)
})
