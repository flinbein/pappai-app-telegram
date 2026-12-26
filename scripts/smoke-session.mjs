import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { authorizationTimeoutMs, packetLimit, parseSession, parseToken, readBounded } from '../src/bootstrap.mjs'
import { connectBot } from '../src/telegram.mjs'

const [, , filename, mode] = process.argv
let step = 'read credentials'
let connection

try {
  assert.ok(filename)
  assert.ok(mode === undefined || mode === '--wait-for-update')
  const credentials = JSON.parse(await readFile(filename, 'utf8'))
  const token = parseToken(credentials.bot_token)
  assert.ok(Number.isInteger(credentials.api_id) && credentials.api_id > 0)
  assert.ok(typeof credentials.api_hash === 'string' && credentials.api_hash.length > 0)
  const { TELEGRAM_BOT_TOKEN: _botToken, ...env } = process.env

  step = 'authorize the test bot'
  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/authorize.mjs', import.meta.url))], {
    stdio: ['pipe', 'pipe', 'ignore'],
    signal: AbortSignal.timeout(authorizationTimeoutMs + 5000),
    env: { ...env, TELEGRAM_API_ID: String(credentials.api_id), TELEGRAM_API_HASH: credentials.api_hash,
      TELEGRAM_CALLER: 'local-session-smoke' }
  })
  const completed = new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', resolve)
  })
  child.stdin.on('error', () => {})
  child.stdin.end(token)
  const [bytes, code] = await Promise.all([readBounded(child.stdout, packetLimit), completed])
  assert.equal(code, 0)
  const session = parseSession(JSON.parse(bytes.toString('utf8')))
  console.log('Authorizer returned a session and closed its connection.')

  step = 'open the transferred session'
  connection = await connectBot(session)
  assert.equal(String(connection.bot.id), session.botId)
  assert.equal(connection.bot.isBot, true)
  await connection.activate()
  await connection.close()
  connection = undefined
  console.log('Bot verified its identity and started its update loop.')

  step = 'reopen the transferred session'
  let markUpdate
  const received = new Promise(resolve => { markUpdate = resolve })
  connection = await connectBot(session, { onUpdate: update => {
    if (update.name === 'new_message') markUpdate()
  } })
  assert.equal(String(connection.bot.id), session.botId)
  await connection.activate()
  console.log('Bot restored the session without the API hash.')

  if (mode === '--wait-for-update') {
    step = 'wait for a test message'
    console.log('Send a message to the test bot within 60 seconds.')
    const { promise, resolve } = Promise.withResolvers()
    const timer = setTimeout(() => resolve(false), 60_000)
    try { assert.equal(await Promise.race([received.then(() => true), promise]), true) }
    finally { clearTimeout(timer) }
    console.log('An incoming message update was received.')
  }
} catch {
  process.stderr.write('Telegram session smoke check failed while trying to ' + step + '.\n')
  process.exitCode = 1
} finally {
  if (connection) await connection.close().catch(() => { process.exitCode = 1 })
}

await new Promise(resolve => process.stdout.write('', resolve))
await new Promise(resolve => process.stderr.write('', resolve))
process.exit(process.exitCode ?? 0)
