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
    assert.deepEqual(args, ['call', 'authorizer', 'telegram.auth.createBotSession', '{}', '--stdin', '--stdout'])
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

test('bot process resolves an incoming update publication after the controller accepts it', async () => {
  const input = new PassThrough()
  const output = new PassThrough()
  let publication
  const outgoing = once(output, 'data')
  const done = runBotProcess({
    input, output,
    createConnection(_onStatus, publish) {
      return {
        async start() { publication = publish('telegram.message.created', { origin: 'telegram' }, true) },
        async stop() {}
      }
    }
  })
  try {
    const [frame] = await outgoing
    const record = JSON.parse(frame)
    assert.equal(record.method, 'publish')
    assert.deepEqual(record.params, { event: 'telegram.message.created', data: { origin: 'telegram' } })
    assert.equal(await Promise.race([publication.then(() => 'accepted'), Promise.resolve('pending')]), 'pending')
    input.write(JSON.stringify({ id: record.id, result: {} }) + '\n')
    assert.deepEqual(await publication, {})
  } finally {
    input.end()
    await done
  }
})

test('bot process uses trusted caller/APP IDs for retry, lends files through call.lent and records owners', async () => {
  const input = new PassThrough()
  const output = new PassThrough()
  const frames = []
  const pending = new Map()
  const recorded = []
  const result = id => new Promise(resolve => pending.set(id, resolve))
  const deliver = record => input.write(JSON.stringify(record) + '\n')
  output.on('data', bytes => {
    const frame = JSON.parse(bytes.toString())
    if (frame.method) frames.push(frame)
    if (frame.method === 'me') deliver({ id: frame.id, result: { id: 'my-app' } })
    pending.get(frame.id)?.(frame.result ?? frame.error)
  })
  const done = runBotProcess({
    input, output,
    leaseFiles: lent => lent ? { lent, async writeFrom(path) { return path === '/files/out.bin' ? 8 : 0 } } : null,
    owners: { recordResult: (result, owner) => recorded.push([result.message.messageId, owner]), prune() {} },
    createConnection() {
      return {
        async start() {}, async stop() {},
        messages: {
          async send(data, context) {
            assert.equal(context.appId, 'my-app')
            assert.equal(context.callerId, 'trusted-origin')
            assert.equal(context.callId, 'follow-up')
            assert.equal(context.files, null)
            assert.equal(data.retryOfCallId, 'first')
            return { ok: true, message: { chatId: '-100', messageId: 7 } }
          },
          media: { async download(data, context) {
            assert.equal(context.files.lent, 'lent-1')
            return { ok: true, bytesWritten: await context.files.writeFrom(data.destinationPath, '/tmp/attachment') }
          } }
        }
      }
    }
  })
  const sent = result(1)
  const download = result(2)
  const unknown = result(3)
  deliver({ id: 1, method: 'telegram.message.send', params: { input: { retryOfCallId: 'first' },
    call: { id: 'follow-up', from: 'trusted-origin', lent: null } } })
  deliver({ id: 2, method: 'telegram.media.download', params: { input: { destinationPath: '/files/out.bin' },
    call: { id: 'download', from: 'reader', lent: 'lent-1' } } })
  deliver({ id: 3, method: 'telegram.nothing', params: { input: {}, call: { id: 'x', from: 'reader' } } })
  assert.deepEqual(await sent, { ok: true, message: { chatId: '-100', messageId: 7 } })
  assert.deepEqual(await download, { ok: true, bytesWritten: 8 })
  assert.equal((await unknown).code, 'telegram.unknown_method')
  assert.deepEqual(frames.map(frame => frame.method), ['me'])
  assert.deepEqual(recorded, [[7, 'trusted-origin']])
  input.end()
  await done
})

test('PFS clients route Telegram file uploads through the main connection', async () => {
  const client = createTelegramClient({ apiId: 123, usePfs: true })
  const network = client._client.mt.network
  const calls = []
  network.getPrimaryDcId = () => 2
  network._call = async (request, params) => { calls.push([request._, params]); return true }
  try {
    const upload = { kind: 'upload', abortSignal: new AbortController().signal }
    await network.call({ _: 'upload.saveFilePart', bytes: Buffer.alloc(8) }, upload)
    await network.call({ _: 'upload.saveBigFilePart', bytes: Buffer.alloc(8) }, upload)
    await network.call({ _: 'upload.getFile', limit: 8 }, { kind: 'download' })
    assert.deepEqual(calls, [
      ['upload.saveFilePart', { ...upload, kind: 'main' }],
      ['upload.saveBigFilePart', { ...upload, kind: 'main' }],
      ['upload.getFile', { kind: 'download' }]
    ])
    assert.equal(upload.kind, 'upload')
  } finally {
    await client.destroy()
  }
})
