import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { PassThrough, Writable } from 'node:stream'
import test from 'node:test'
import { runTypingProcess } from '../examples/typing/typing.mjs'

const config = { agentId: 'agent-id', session: 'telegram-topic', botId: 'bot-app-id', chatId: '-1000000000642', topicId: '42' }
const eventName = 'agent.session.status.updated'

function fixture(options = config) {
  const input = new PassThrough()
  const requests = []
  const output = new Writable({ write(chunk, _, callback) { requests.push(JSON.parse(chunk)); callback() } })
  const active = new Set()
  const timers = {
    setTimeout(callback, delay) {
      const handle = { callback, delay }
      active.add(handle)
      return handle
    },
    clearTimeout(handle) { active.delete(handle) }
  }
  const completion = runTypingProcess({ input, output, config: options, timers })
  const send = record => input.write(JSON.stringify(record) + '\n')
  return {
    requests, active, send,
    status(status, from = config.agentId, data = {}) { send({ method: '$.event', params: { name: eventName, from, data: { status, session: config.session, ...data } } }) },
    reply(index, result = { ok: true }) { send({ id: requests[index].id, result }) },
    refresh() { return [...active].find(timer => timer.delay === 4000) },
    fire(handle) { active.delete(handle); handle.callback() },
    async close() { input.end(); await completion }
  }
}

test('typing renews a verified working status once per refresh and cancels on idle', async () => {
  const app = fixture()
  try {
    app.status('working', 'another-agent', { sender: config.agentId })
    app.status('working', config.agentId, { sender: 'another-node', chatId: '1', topicId: 7 })
    app.status('working')
    await setImmediate()
    assert.equal(app.requests.length, 1)
    assert.deepEqual(app.requests[0].params, {
      node: config.botId, method: 'telegram.chat.setAction',
      input: { chatId: config.chatId, topicId: 42, action: 'typing' }
    })
    const refresh = app.refresh()
    app.reply(0)
    await setImmediate()
    app.fire(refresh)
    assert.equal(app.requests[1].params.input.action, 'typing')
    const stale = app.refresh()
    app.status('idle', config.agentId, { session: 'other-topic' })
    assert.ok(app.refresh())
    app.status('idle')
    app.status('idle')
    await setImmediate()
    assert.equal(app.requests.length, 2)
    assert.equal(app.refresh(), undefined)
    app.fire(stale)
    app.reply(0)
    app.reply(1)
    await setImmediate()
    assert.deepEqual(app.requests.map(item => item.params.input.action), ['typing', 'typing', 'cancel'])
  } finally {
    await app.close()
  }
  assert.equal(app.active.size, 0)
})

test('a late callback from an older working period cannot renew a later period', async () => {
  const app = fixture({ ...config, topicId: '' })
  try {
    app.status('working')
    await setImmediate()
    const stale = app.refresh()
    app.reply(0)
    app.status('idle')
    app.status('working')
    await setImmediate()
    app.reply(1)
    await setImmediate()
    app.reply(2)
    await setImmediate()
    app.fire(stale)
    assert.deepEqual(app.requests.map(item => item.params.input), [
      { chatId: config.chatId, action: 'typing' },
      { chatId: config.chatId, action: 'cancel' },
      { chatId: config.chatId, action: 'typing' }
    ])
  } finally {
    await app.close()
  }
})

test('malformed configuration is rejected before receiving any status', async () => {
  for (const invalid of [{ ...config, session: '' }, { ...config, botId: '' }, { ...config, chatId: '1.0' }, { ...config, topicId: '0' }]) {
    await assert.rejects(runTypingProcess({ input: new PassThrough(), output: new PassThrough(), config: invalid }),
      /Invalid typing configuration/)
  }
})
