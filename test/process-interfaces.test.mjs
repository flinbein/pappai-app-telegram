import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { PassThrough, Readable, Writable } from 'node:stream'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { requestSession, runBotProcess } from '../src/pappai.mjs'
import { createTelegramClient } from '../src/telegram.mjs'

const packet = { apiId: 123, botId: '42', session: 'mock-session' }

function childProcess(output, code, onInput) {
  const child = new EventEmitter()
  child.stdout = Readable.from([Buffer.from(output)])
  child.stdin = new Writable({
    write(bytes, _encoding, callback) { onInput(bytes.toString()); callback() }
  })
  child.kill = () => {}
  child.stdin.on('finish', () => setImmediate(() => child.emit('close', code)))
  return child
}

test('authorizer child receives token only on stdin and must exit successfully', async () => {
  let input
  const options = { authorizerId: 'authorizer', token: '42:secret', env: { PATH: '/bin', TELEGRAM_BOT_TOKEN: '42:secret' } }
  assert.deepEqual(await requestSession(options, (program, args, setup) => {
    assert.equal(program, 'pappai')
    assert.deepEqual(args, ['cli', '--pipe', 'authorizer', 'telegram.auth.createBotSession', '{}'])
    assert.deepEqual(setup.env, { PATH: '/bin' })
    return childProcess(JSON.stringify(packet), 0, bytes => { input = bytes })
  }), packet)
  assert.equal(input, '42:secret')
  await assert.rejects(requestSession(options, () => childProcess(JSON.stringify(packet), 1, () => {})),
    /authorizer/i)
})

test('real mtcute client has temporary keys enabled and imports session without api hash', async () => {
  const authorizer = createTelegramClient({ apiId: 123, apiHash: 'secret', usePfs: true })
  const bot = createTelegramClient({ apiId: 123, usePfs: true })
  try {
    assert.equal(authorizer._client.mt.network.params.usePfs, true)
    assert.equal(bot._client.mt.network.params.usePfs, true)
    assert.deepEqual(await bot.getApiCredentials(), { id: 123, hash: '' })
    await authorizer.prepare()
    const primary = authorizer._client.mt._defaultDcs.main.id
    await authorizer._client.mt.storage.provider.authKeys.set(primary, Buffer.alloc(256, 91))
    const session = await authorizer.exportSession()
    await bot.importSession(session)
    assert.deepEqual(Buffer.from(await bot._client.mt.storage.provider.authKeys.get(primary)), Buffer.alloc(256, 91))
    const permanentKeyId = createHash('sha1').update(Buffer.alloc(256, 91)).digest().subarray(12)
    const codec = authorizer._client.mt.params.transport.packetCodec()
    assert.throws(() => codec.encode(permanentKeyId), /permanent key/i)
  } finally {
    await Promise.all([authorizer.destroy(), bot.destroy()])
  }
})

test('persistent pappai process serves status and reauthorize through JSON lines', async () => {
  const input = new PassThrough()
  const output = new PassThrough()
  const messages = []
  output.on('data', bytes => messages.push(JSON.parse(bytes.toString())))
  const status = { ok: true, state: 'ready' }
  const done = runBotProcess({
    input, output,
    createConnection(publish) {
      return {
        async start() { publish(status) },
        status: () => status,
        async reauthorize() { return status },
        async stop() {}
      }
    }
  })
  input.write(JSON.stringify({ id: 'one', method: 'telegram.bot.getStatus' }) + '\n')
  input.write(JSON.stringify({ id: 'two', method: 'telegram.bot.reauthorize' }) + '\n')
  await once(output, 'data')
  await new Promise(resolve => setImmediate(resolve))
  input.end()
  await done
  assert.deepEqual(messages.filter(message => message.result), [
    { id: 'one', result: status }, { id: 'two', result: status }
  ])
  assert.equal(messages[0].params.event, 'telegram.bot.statusChanged')
})
