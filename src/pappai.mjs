import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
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

export async function runBotProcess({ input, output, createConnection }) {
  let alive = true
  const send = record => {
    if (alive) output.write(JSON.stringify(record) + '\n')
  }
  const publish = (event, data) => send({ id: randomUUID(), method: 'publish', params: { event, data } })
  const connection = createConnection(({ state, bot }) => publish('telegram.bot.statusChanged',
    { state, bot, occurredAt: new Date().toISOString() }), publish)
  const lines = createInterface({ input, crlfDelay: Infinity })
  const reply = async line => {
    let record
    try { record = JSON.parse(line) } catch { return }
    if (typeof record?.id !== 'string' || typeof record.method !== 'string') return
    try {
      if (record.method === 'telegram.bot.getStatus') send({ id: record.id, result: connection.status() })
      else if (record.method === 'telegram.bot.reauthorize') {
        send({ id: record.id, result: await connection.reauthorize() })
      } else if (record.method === 'telegram.message.get' || record.method === 'telegram.message.send') {
        const action = record.method === 'telegram.message.get' ? 'get' : 'send'
        const methods = connection.messages
        const result = methods ? await methods[action](record.data) : { ok: false, code: 'not_ready' }
        send({ id: record.id, result })
      } else send({ id: record.id, error: { message: 'Unknown method' } })
    } catch {
      send({ id: record.id, error: { message: 'Telegram operation failed' } })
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
    clearInterval(interval)
    process.off('SIGTERM', shutdown)
    process.off('SIGINT', shutdown)
    await connection.stop()
  }
}
