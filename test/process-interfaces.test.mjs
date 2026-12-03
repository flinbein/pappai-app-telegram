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

test('bot process correlates delegation replies and uses trusted caller/APP IDs for retry', async () => {
  const input = new PassThrough()
  const output = new PassThrough()
  const frames = []
  const pending = new Map()
  const result = id => new Promise(resolve => pending.set(id, resolve))
  const deliver = record => input.write(JSON.stringify(record) + '\n')
  output.on('data', bytes => {
    const frame = JSON.parse(bytes.toString())
    if (frame.method) frames.push(frame)
    if (frame.method === 'me') deliver({ id: frame.id, result: { id: 'my-app' } })
    if (frame.method === 'files.copy') deliver({ id: frame.id, result: { bytesCopied: 8 } })
    pending.get(frame.id)?.(frame.result)
  })
  const done = runBotProcess({
    input, output,
    createConnection() {
      return {
        async start() {}, async stop() {},
        messages: {
          async send(data, context) {
            assert.equal(context.appId, 'my-app')
            assert.equal(context.callerId, 'trusted-origin')
            assert.equal(context.callId, 'follow-up')
            assert.equal(data.retryOfCallId, 'first')
            return { ok: true }
          },
          media: { async download(data, context) {
            const copied = await context.copyFile({
              callId: context.callId, from: { self: '/tmp/attachment' }, to: { caller: data.destinationPath }
            })
            return { ok: true, bytesWritten: copied.bytesCopied }
          } }
        }
      }
    }
  })
  const sent = result('follow-up')
  const download = result('download')
  deliver({ id: 'follow-up', from: 'trusted-origin', method: 'telegram.message.send', data: { retryOfCallId: 'first' } })
  deliver({ id: 'download', from: 'reader', method: 'telegram.media.download', data: { destinationPath: '/files/out.bin' } })
  assert.deepEqual(await sent, { ok: true })
  assert.deepEqual(await download, { ok: true, bytesWritten: 8 })
  assert.deepEqual(frames.map(frame => frame.method), ['me', 'files.copy'])
  assert.deepEqual(frames[1].params, {
    callId: 'download', from: { self: '/tmp/attachment' }, to: { caller: '/files/out.bin' }
  })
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
