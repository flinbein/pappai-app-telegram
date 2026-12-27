import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import { createLeaseFiles } from './lease-files.mjs'
import { errorRecord, parseChannelRecord } from './process-rpc.mjs'
import { startBotStreamServer } from './bot-streams.mjs'
import { authorizationTimeoutMs, packetLimit, parseSession, parseToken, readBounded } from './bootstrap.mjs'

export async function requestSession({ authorizerId, token, env = process.env }, spawnChild = spawn) {
  if (typeof authorizerId !== 'string' || !authorizerId || authorizerId.startsWith('-')) {
    throw new Error('Invalid authorizer APP ID')
  }
  token = parseToken(token)
  const { TELEGRAM_BOT_TOKEN: _botToken, TELEGRAM_API_HASH: _apiHash, ...childEnv } = env
  // The authorizer reads the token from the call's stdin stream and writes the session packet to its stdout stream.
  const child = spawnChild('pappai', ['call', authorizerId, 'telegram.auth.createBotSession', '{}', '--stdin', '--stdout'], {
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
  ...['get', 'send', 'edit', 'disableCallbacks', 'delete', 'sendDice', 'sendLocation', 'sendVenue', 'sendContact', 'sendMedia', 'sendAlbum', 'sendRich', 'editRich',
    'sendRichFromMessage', 'editRichFromMessage', 'copy', 'forward', 'pin', 'unpin', 'unpinAll', 'setReaction']
    .map(name => [prefix + name, name]),
  ['telegram.callback.answer', 'answerCallback'],
  ['telegram.joinRequest.answer', 'answerJoinRequest'],
  ['telegram.poll.send', 'sendPoll'],
  ['telegram.poll.close', 'closePoll'],
  ['telegram.chat.get', 'getChat'],
  ['telegram.topic.get', 'getTopic'],
  ['telegram.topic.create', 'createTopic'],
  ['telegram.topic.edit', 'editTopic'],
  ['telegram.topic.close', 'closeTopic'],
  ['telegram.topic.reopen', 'reopenTopic'],
  ['telegram.topic.delete', 'deleteTopic'],
  ['telegram.invite.create', 'createInvite'],
  ['telegram.chat.setAction', 'setChatAction']
])
const sends = new Set(['send', 'sendDice', 'sendLocation', 'sendVenue', 'sendContact', 'sendPoll', 'sendMedia', 'sendAlbum', 'sendRich', 'sendRichFromMessage', 'copy', 'forward', 'createTopic'])
const notReady = { ok: false, code: 'not_ready' }

export async function runBotProcess({ input, output, createConnection, streamSocket, leaseFiles = createLeaseFiles, owners }) {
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
  const publish = (event, data, acknowledge = false, to) => {
    const params = { event, data, ...(to !== undefined && { to }) }
    return acknowledge ? request('publish', params) : send({ id: randomUUID(), method: 'publish', params })
  }
  const connection = createConnection(({ state, bot }) => publish('telegram.bot.statusChanged',
    { state, bot, occurredAt: new Date().toISOString() }), publish)
  const lines = createInterface({ input, crlfDelay: Infinity })
  const shutdownSignal = new AbortController()
  const cancels = new Map()

  const reply = async line => {
    const record = parseChannelRecord(line)
    if (!record) return
    if (record.kind === 'reply') {
      const complete = pending.get(record.id)
      pending.delete(record.id)
      complete?.(record)
      return
    }
    if (record.kind === 'cancel') {
      cancels.get(record.id)?.abort()
      return
    }
    if (record.kind !== 'call') return
    const { id, method, input: data, call } = record
    const action = methods.get(method)
    const active = connection.messages
    const cancel = new AbortController()
    cancels.set(id, cancel)
    const context = {
      callId: call.id ?? String(id), callerId: call.from, request,
      signal: AbortSignal.any([shutdownSignal.signal, cancel.signal]),
      files: leaseFiles(call.lent)
    }
    try {
      let result
      if (method === 'telegram.bot.getStatus') result = connection.status()
      else if (method === 'telegram.bot.reauthorize') result = await connection.reauthorize()
      else if (method === 'telegram.media.download') {
        result = active ? await active.media.download(data, context) : notReady
      } else if (action) {
        if (active && sends.has(action)) context.appId = await ownId()
        result = active ? await active[action](data, context) : notReady
        // Events about these messages go to the node that sent them.
        if (sends.has(action)) owners?.recordResult(result, call.from, call.lease, data?.tag)
      } else {
        send(errorRecord(id, 'unknown_method', 'Unknown method ' + method))
        return
      }
      send({ id, result })
    } catch {
      send(errorRecord(id, 'failed', 'Telegram operation failed'))
    } finally {
      cancels.delete(id)
    }
  }
  lines.on('line', line => { void reply(line) })
  const interval = setInterval(() => { void connection.check?.().catch(() => {}) }, 15_000)
  const pruning = setInterval(() => { try { owners?.prune() } catch { /* Retried next hour. */ } }, 3_600_000)
  const shutdown = () => lines.close()
  process.once('SIGTERM', shutdown)
  process.once('SIGINT', shutdown)
  input.once('close', shutdown)
  lines.on('error', shutdown)
  const closed = new Promise(resolve => lines.once('close', resolve))
  let streamServer
  try {
    if (streamSocket) streamServer = await startBotStreamServer({
      socketPath: streamSocket, getMessages: () => connection.messages, getAppId: ownId, leaseFiles, owners
    })
    void connection.start()
    await closed
  } finally {
    alive = false
    shutdownSignal.abort()
    for (const complete of pending.values()) complete({})
    pending.clear()
    clearInterval(interval)
    clearInterval(pruning)
    lines.close()
    input.off('close', shutdown)
    streamServer?.close()
    streamServer?.closeAllConnections()
    process.off('SIGTERM', shutdown)
    process.off('SIGINT', shutdown)
    await connection.stop()
  }
}
