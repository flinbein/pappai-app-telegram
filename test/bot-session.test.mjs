import assert from 'node:assert/strict'
import test from 'node:test'
import { createBotConnection } from '../src/bot-session.mjs'

const packet = { apiId: 123, botId: '42', session: 'mock-session' }
const revoked = () => Object.assign(new Error('telegram rejected the key'), { text: 'SESSION_REVOKED' })

function setup({ saved = null, probe = async () => ({ id: 42, isBot: true }), authorize } = {}) {
  const calls = []
  const connection = createBotConnection({
    store: { async load() { return saved }, async save(next) { saved = next } },
    async requestSession() { calls.push('authorize'); return authorize ? authorize() : packet },
    async connect(candidate) {
      calls.push('connect')
      const bot = await probe(candidate)
      return { bot, async activate() { calls.push('activate') }, async close() { calls.push('close') } }
    }
  })
  return { connection, calls, saved: () => saved }
}

test('first launch issues once and restart reuses the saved session', async () => {
  const first = setup()
  await first.connection.start()
  assert.equal(first.connection.status().state, 'ready')
  assert.deepEqual(first.calls, ['authorize', 'connect', 'activate'])
  const restart = setup({ saved: first.saved() })
  await restart.connection.start()
  assert.equal(restart.connection.status().state, 'ready')
  assert.deepEqual(restart.calls, ['connect', 'activate'])
})

test('revocation survives restart and new session requires explicit command', async () => {
  const saved = { ...packet, revoked: false }
  const first = setup({ saved, probe: async () => { throw revoked() } })
  await first.connection.start()
  assert.equal(first.connection.status().state, 'authorization_required')
  assert.equal(first.saved().revoked, true)
  const restart = setup({ saved: first.saved() })
  await restart.connection.start()
  assert.deepEqual(restart.calls, [])
  assert.equal((await restart.connection.reauthorize()).ok, true)
  assert.equal(restart.saved().revoked, false)
  assert.deepEqual(restart.calls, ['authorize', 'connect', 'activate'])
})

test('a replacement for a different bot leaves the original session active', async () => {
  const fixture = setup({ saved: { ...packet, revoked: false },
    authorize: () => ({ ...packet, botId: '44', session: 'other' }) })
  await fixture.connection.start()
  assert.equal((await fixture.connection.reauthorize()).ok, false)
  assert.equal(fixture.connection.status().state, 'ready')
  assert.deepEqual(fixture.calls, ['connect', 'activate', 'authorize'])
  assert.deepEqual(fixture.saved(), { ...packet, revoked: false })
})

test('a network failure keeps the known session for a reconnect', async () => {
  let attempts = 0
  const fixture = setup({ saved: { ...packet, revoked: false }, probe: async () => {
    if (++attempts === 1) throw new Error('offline')
    return { id: 42, isBot: true }
  } })
  await fixture.connection.start()
  assert.equal(fixture.connection.status().state, 'reconnecting')
  await fixture.connection.start()
  assert.equal(fixture.connection.status().state, 'ready')
  assert.deepEqual(fixture.calls, ['connect', 'connect', 'activate'])
})
