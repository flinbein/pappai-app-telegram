import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import { runDownloadStream } from './media-download.mjs'
import { runMessageStream } from './media-send.mjs'
import { authorizationTimeoutMs, packetLimit, parseSession, parseToken, readBounded } from './bootstrap.mjs'

export async function requestSession({ authorizerId, token, env = process.env }, spawnChild = spawn) {
  if (typeof authorizerId !== 'string' || !authorizerId || authorizerId.startsWith('-')) {
    throw new Error('Invalid authorizer APP ID')
  }
  token = parseToken(token)
  const { TELEGRAM_BOT_TOKEN: _botToken, TELEGRAM_API_HASH: _apiHash, ...childEnv } = env
  const child = spawnChild('pappai', ['cli', '--pipe', authorizerId, 'telegram.auth.createBotSession', '{}'], {
    env: childEnv, stdio: ['pipe', 'pipe', 'ignore'], signal: AbortSignal.timeout(authorizationTimeoutMs + 5000)
  })
  const completed = new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', resolve)
  })
  child.stdin.on('error', () => {})
  child.stdin.end(token)
  try {
    const [bytes, code] = await Promise.all([readBounded(child.stdout, packetLimit), completed])
    if (code !== 0) throw new Error('Authorizer call failed')
    return parseSession(JSON.parse(bytes.toString('utf8')))
  } catch {
    child.kill()
    throw new Error('Authorizer call failed')
  }
}

const prefix = 'telegram.message.'
const methods = new Map([
  ...['get', 'send', 'edit', 'delete', 'sendDice', 'sendMedia', 'sendAlbum', 'sendRich', 'editRich',
    'sendRichFromMessage', 'editRichFromMessage', 'copy', 'forward', 'pin', 'unpin', 'unpinAll', 'setReaction']
    .map(name => [prefix + name, name]),
  ['telegram.callback.answer', 'answerCallback'],
  ['telegram.chat.get', 'getChat'],
  ['telegram.topic.get', 'getTopic'],
  ['telegram.chat.setAction', 'setChatAction']
])
const streamMethods = new Set(['sendStream', 'editStream', 'sendRichStream', 'editRichStream']
  .map(name => prefix + name))
const sends = new Set(['send', 'sendDice', 'sendMedia', 'sendAlbum', 'sendRich', 'sendRichFromMessage', 'copy', 'forward'])
const notReady = { ok: false, code: 'not_ready' }

export async function runBotProcess({ input, output, createConnection, spawnChild = spawn }) {
  let alive = true
  const send = record => {
    if (alive) output.write(JSON.stringify(record) + '\n')
  }
  const pending = new Map()
  const request = (method, params = {}) => new Promise((resolve, reject) => {
    if (!alive || pending.size >= 24) {
      reject(Error('Executor request unavailable'))
      return
    }
    const id = randomUUID()
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(Error('Executor request timed out'))
    }, 30_000)
    pending.set(id, response => {
      clearTimeout(timer)
      if (Object.hasOwn(response, 'result')) resolve(response.result)
      else reject(Error('Executor request failed'))
    })
    send({ id, method, params })
  })
  let identity
  function ownId() {
    return identity ??= request('me').then(result => {
      if (typeof result?.id !== 'string' || !result.id) throw Error('APP identity unavailable')
      return result.id
    }).catch(error => {
      identity = undefined
      throw error
    })
  }
  const publish = (event, data, acknowledge = false) => acknowledge
    ? request('publish', { event, data })
    : send({ id: randomUUID(), method: 'publish', params: { event, data } })
  const connection = createConnection(({ state, bot }) => publish('telegram.bot.statusChanged',
    { state, bot, occurredAt: new Date().toISOString() }), publish)
  const lines = createInterface({ input, crlfDelay: Infinity })
  const shutdownSignal = new AbortController()

  const reply = async line => {
    let record
    try { record = JSON.parse(line) } catch { return }
    if (typeof record?.id !== 'string') return
    if (typeof record.method !== 'string') {
      const complete = pending.get(record.id)
      pending.delete(record.id)
      complete?.(record)
      return
    }
    const { id, method, data, from: callerId, streamMode } = record
    const action = methods.get(method)
    const active = connection.messages
    const context = { callId: id, callerId, request, signal: shutdownSignal.signal }
    if (streamMode === 'pipe') {
      try {
        if (method === 'telegram.media.stream') {
          await runDownloadStream(id, data, active?.media, spawnChild)
        } else if (streamMethods.has(method)) {
          if (active && (method === prefix + 'sendStream' || method === prefix + 'sendRichStream')) {
            context.appId = await ownId()
          }
          await runMessageStream({ ...context, method, data }, active, spawnChild)
        }
      } catch {
        // The channel may have closed before the process was able to report a result.
      }
      return
    }
    try {
      let result
      if (method === 'telegram.bot.getStatus') result = connection.status()
      else if (method === 'telegram.bot.reauthorize') result = await connection.reauthorize()
      else if (method === 'telegram.media.download') {
        result = active ? await active.media.download(data, {
          ...context, copyFile: params => request('files.copy', params)
        }) : notReady
      } else if (action) {
        if (active && sends.has(action)) context.appId = await ownId()
        result = active ? await active[action](data, context) : notReady
      } else {
        send({ id, error: { message: 'Unknown method' } })
        return
      }
      send({ id, result })
    } catch {
      send({ id, error: { message: 'Telegram operation failed' } })
    }
  }
  lines.on('line', line => { void reply(line) })
  const interval = setInterval(() => { void connection.check?.().catch(() => {}) }, 15_000)
  const shutdown = () => lines.close()
  process.once('SIGTERM', shutdown)
  process.once('SIGINT', shutdown)
  void connection.start()
  try {
    await new Promise(resolve => lines.once('close', resolve))
  } finally {
    alive = false
    shutdownSignal.abort()
    for (const complete of pending.values()) complete({})
    pending.clear()
    clearInterval(interval)
    process.off('SIGTERM', shutdown)
    process.off('SIGINT', shutdown)
    await connection.stop()
  }
}
