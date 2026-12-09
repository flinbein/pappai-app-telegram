import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

const controllerRoot = process.env.PAPPAI_TEST_CONTROLLER_ROOT
const packageRoot = process.env.PAPPAI_TEST_TELEGRAM_PACKAGE
const enabled = process.platform === 'linux' && controllerRoot && packageRoot

async function waitFor(read, ready) {
  for (let attempt = 0; attempt < 50; attempt++) {
    const value = await read()
    if (ready(value)) return value
    await delay(50)
  }
  assert.fail('Timed out waiting for the pappai APP')
}

async function pipe(actor, target, method, data, input = '') {
  const child = spawn('pappai', ['-u', actor, 'cli', '--pipe', target, method, JSON.stringify(data)], {
    signal: AbortSignal.timeout(10_000), stdio: 'pipe'
  })
  const output = []
  const errors = []
  child.stdout.on('data', chunk => output.push(chunk))
  child.stderr.on('data', chunk => errors.push(chunk))
  child.stdin.on('error', () => {})
  child.stdin.end(input)
  const [code] = await once(child, 'close')
  return { code, stdout: Buffer.concat(output), stderr: Buffer.concat(errors).toString() }
}

test('the installed Telegram manifests run together on an INSTANCE controller', { skip: !enabled, timeout: 45_000 }, async () => {
  const { createService } = await import(pathToFileURL(join(controllerRoot, 'src/server.ts')))
  const directory = await mkdtemp('/workspace/telegram-instance-')
  const db = new DatabaseSync(':memory:')
  const service = createService({ db, origin: 'http://localhost' })
  try {
    await service.initialized
    await service.enableAdminCli()
    const admin = service.store.ensureAdmin('telegram@example.test').id
    const call = (node, method, data = {}, grants = {}, caller = admin) =>
      service.controller.call(caller, { node, method, data, timeoutMs: 5000, ...grants })
    const start = id => call(id, '$.lifecycle.start')
    const manifestFile = filename => join(packageRoot, filename)
    const manifestJSON = async filename => JSON.parse(await readFile(manifestFile(filename)))
    const readPackage = { read: '/workspace/node_modules' }
    async function app(name, source, permissions = [readPackage], values = {}) {
      const { id } = await call('~', '$.children.createApp', { name })
      await call(id, '$.permissions.set', { permissions })
      await call(id, '$.app.manifest.getSettingsSchema', { runner: 'process' })
      await call(id, '$.app.manifest.set', { source })
      assert.deepEqual((await call(id, '$.app.runnerConfiguration.list')).pairs, [{ configuration: 'main', runner: 'process' }])
      await call(id, '$.app.runnerConfiguration.set', { configuration: 'main', runner: 'process' })
      if (Object.keys(values).length) await call(id, '$.app.options.set', { values })
      await start(id)
      return id
    }

    const authorizer = await app('Authorizer', { file: manifestFile('authorizer.json') },
      [readPackage], { apiId: '123', apiHash: 'synthetic-hash' })
    assert.doesNotMatch(JSON.stringify(await call(authorizer, '$.app.options.get')), /synthetic-hash/)
    const rejected = await pipe(admin, authorizer, 'telegram.auth.createBotSession', {}, 'invalid-token')
    assert.equal(rejected.code, 1, rejected.stderr)
    assert.equal(rejected.stdout.length, 0)
    assert.doesNotMatch(rejected.stderr, /invalid-token|synthetic-hash/)

    const values = { authorizerAppId: authorizer, botToken: 'invalid-token' }
    const original = await app('Bot entrypoint', { file: manifestFile('bot.json') }, [readPackage], values)
    await waitFor(() => call(original, 'telegram.bot.getStatus'), state => state.state === 'authorization_required')

    const syntheticAuthManifest = await manifestJSON('authorizer.json')
    syntheticAuthManifest.main.settings.cwd = packageRoot
    syntheticAuthManifest.main.settings.triggers[0].run.args = ['-e', [
      'const input = require("node:fs").readFileSync(0, "utf8")',
      'if (input !== "123:synthetic-token" || !process.env.PAPPAI_CALLER || process.env.TELEGRAM_API_HASH !== "synthetic-hash") process.exit(1)',
      'process.stdout.write(JSON.stringify({ apiId: 123, botId: "123", session: "synthetic-session" }))'
    ].join('; ')]
    const syntheticAuth = await app('Synthetic authorizer', { manifest: syntheticAuthManifest }, [readPackage], {
      apiId: '123', apiHash: 'synthetic-hash'
    })

    const bytes = Buffer.from([255, 0, 10, 128, 23])
    const sentAt = new Date().toISOString()
    const snippet = [
      "import { mkdir, writeFile } from 'node:fs/promises'",
      "import { get as httpGet } from 'node:http'",
      'import { runBotProcess, requestSession } from ' + JSON.stringify(join(packageRoot, 'src/pappai.mjs')),
      'import { withProcessRpc } from ' + JSON.stringify(join(packageRoot, 'src/process-rpc.mjs')),
      "await mkdir('/tmp/pappai-telegram', { recursive: true })",
      'const bytes = Buffer.from(' + JSON.stringify([...bytes]) + ')',
      'const sentAt = ' + JSON.stringify(sentAt),
      "const frame = data => ({ ...data, text: 'scoped text', sentAt, outgoing: false, kind: 'text' })",
      "const sent = { ok: true, message: frame({ chatId: '123', messageId: 7 }) }",
      "const setChatAction = async data => { await writeFile('/tmp/typing-action', data.action); return { ok: true } }",
      "await withProcessRpc(rpc => runBotProcess({ ...rpc, streamSocket: '/tmp/pappai-telegram/streams.sock', createConnection: (_status, publish) => ({",
      "  async start() { const packet = await requestSession({ authorizerId: process.env.TELEGRAM_AUTHORIZER_APP_ID, token: process.env.TELEGRAM_BOT_TOKEN });",
      "    if (packet.session !== 'synthetic-session') process.exit(1); this.ready = true },",
      "  stop() {}, status() { return { ok: true, state: this.ready ? 'ready' : 'connecting' } },",
      "  reauthorize() { process.exit(17) },",
      "  messages: { setChatAction, send: () => sent, edit: () => sent, sendRich: () => sent, editRich: () => sent,",
      "    get: data => ({ ok: true, message: frame(data) }),",
      "    sendPoll(data, context) { if (!context.appId || !context.callerId) throw Error('missing caller identity');",
      "      return { ok: true, chatId: data.chatId, topicId: data.topicId, messageId: 7, poll: {",
      "        id: '12', question: data.question, options: data.options.map((text, i) => ({ id: 'opt' + i, text })),",
      "        closed: false, anonymous: true } } },",
      "    async closePoll(data) { await publish('telegram.poll.updated', { ...data, pollId: '12', closed: true }, true); return { ok: true } },",
      "    answerJoinRequest() { return { ok: true } },",
      "    async sendMedia(data, context) { try {",
      "      const { handle } = await context.request('files.open', { callId: context.callId, path: data.media.source.path, mode: 'read' });",
      "      const content = await new Promise((resolve, reject) => {",
      "        httpGet({ socketPath: process.env.PAPPAI_FILES_SOCKET, path: '/' + handle }, async response => {",
      "          try { const chunks = []; for await (const chunk of response) chunks.push(chunk); resolve(Buffer.concat(chunks)) } catch (error) { reject(error) }",
      "        }).on('error', reject)",
      "      }); return content.equals(bytes) ? sent : { ok: false, code: 'wrong_file' }",
      "    } catch { return { ok: false, code: 'source_denied' } } },",
      "    media: { async stream(_, { output }) { output.write(bytes); return { ok: true } },",
      "      async download(data, context) {",
      "        await writeFile('/tmp/payload', bytes);",
      "        try { const copy = await context.copyFile({ callId: context.callId, from: { self: '/tmp/payload' }, to: { caller: data.destinationPath } });",
      "          return { ok: true, bytesWritten: copy.bytesCopied } } catch { return { ok: false, code: 'destination_denied' } }",
      "      } } }",
      '}) }))'
    ].join('\n')
    const fixture = join(directory, 'bot.mjs')
    await writeFile(fixture, snippet)
    const botManifest = await manifestJSON('bot.json')
    botManifest.main.settings.cwd = packageRoot
    botManifest.main.settings.persistent.bot.args = [fixture]
    const permissions = [readPackage, { read: directory }, { node: syntheticAuth, methods: 'telegram.auth.createBotSession' }]
    const fake = await app('Bot with synthetic Telegram', { manifest: botManifest }, permissions, {
      authorizerAppId: syntheticAuth, botToken: '123:synthetic-token'
    })
    await waitFor(() => call(fake, 'telegram.bot.getStatus'), value => value.state === 'ready')

    const address = { chatId: '123', topicId: 42, messageId: 7 }
    const input = { chatId: address.chatId, topicId: address.topicId }
    const download = await pipe(admin, fake, 'telegram.media.stream', address)
    assert.equal(download.code, 0, download.stderr)
    assert.deepEqual(download.stdout, bytes)
    for (const [method, data, body] of [
      ['sendStream', input, { text: 'hello' }],
      ['editStream', address, { text: 'changed' }],
      ['sendRichStream', input, { rich: { format: 'markdown', body: 'hello' } }],
      ['editRichStream', address, { rich: { format: 'markdown', body: 'changed' } }]
    ]) {
      const response = await pipe(admin, fake, 'telegram.message.' + method, data, JSON.stringify(body))
      assert.equal(response.code, 0, response.stderr)
      assert.equal(JSON.parse(response.stdout).ok, true)
    }

    const destinationPath = join(directory, 'download')
    const payload = { ...address, destinationPath }
    const downloadRpc = grants => call(fake, 'telegram.media.download', payload, grants)
    assert.equal((await downloadRpc({})).ok, false)
    assert.deepEqual(await downloadRpc({ create: [destinationPath] }), { ok: true, bytesWritten: bytes.length })
    assert.deepEqual(await readFile(destinationPath), bytes)
    assert.equal((await downloadRpc({ create: [destinationPath] })).ok, false)
    assert.deepEqual(await downloadRpc({ write: [destinationPath] }), { ok: true, bytesWritten: bytes.length })

    const upload = { ...input, media: { type: 'document', source: { type: 'file', path: destinationPath } } }
    assert.equal((await call(fake, 'telegram.message.sendMedia', upload)).ok, false)
    assert.equal((await call(fake, 'telegram.message.sendMedia', upload, { read: [destinationPath] })).ok, true)

    const scoped = { type: 'object', required: ['chatId', 'topicId'],
      properties: { chatId: { const: '123' }, topicId: { const: 42 } } }
    const readPolls = 'readPolls'
    const membership = 'telegram.bot.membershipChanged'
    const memberChanged = 'telegram.member.changed'
    const joinRequest = 'telegram.joinRequest.received'
    const answerJoinRequest = 'telegram.joinRequest.answer'
    const groupScope = { type: 'object', required: ['chatId'], properties: { chatId: { const: '-1001234567890' } } }
    const memberScope = { type: 'object', required: ['chatId', 'userId'],
      properties: { ...groupScope.properties, userId: { const: '42' } } }
    const subscriber = await app('Poll subscriber', { manifest: { main: { settings: {
      cwd: packageRoot,
      features: { [readPolls]: { type: 'method', version: '1', description: 'Read observed poll events' } },
      persistent: { reader: { command: 'node', args: ['-e', [
        "const socket = require('node:net').createConnection(process.env.PAPPAI_PROCESS_SOCKET)",
        "const events = []",
        "require('node:readline').createInterface({ input: socket }).on('line', line => {",
        "  const record = JSON.parse(line)",
        "  if (record.event) events.push(record.data)",
        "  if (record.method === 'readPolls') socket.write(JSON.stringify({ id: record.id, result: events }) + '\\n')",
        "})"
      ].join('\n')], methods: [readPolls],
        subscriptions: { telegram: { events: ['telegram.poll.updated', membership, joinRequest, memberChanged] } } } }
    } } } }, [readPackage, { node: fake, discover: true, events: { 'telegram.poll.updated': scoped,
        [membership]: groupScope, [joinRequest]: groupScope, [memberChanged]: memberScope },
      methods: { 'telegram.poll.send': scoped, 'telegram.poll.close': scoped, [answerJoinRequest]: groupScope }
    }])
    const helpParams = { node: fake, features: ['telegram', 'telegram.**'], doc: true, schema: true }
    const help = service.controller.help(subscriber, helpParams)
    assert.deepEqual(Object.keys(help).sort(), Object.keys(botManifest.main.settings.features).sort())
    assert.equal(help['telegram.bot.getStatus'].schema.output.properties.ok.const, true)
    assert.equal(help[membership].schema.data.additionalProperties, false)
    assert.ok(help[memberChanged].schema.data.required.includes('userId'))
    assert.equal(help['telegram.media.stream'].pipe, true)

    const reader = service.store.create('~', 'user', { name: 'Telegram agent fixture', email: 'telegram-agent@example.test',
      permissions: [{ node: fake, discover: true, methods: 'telegram.bot.getStatus', events: { [joinRequest]: groupScope } }] }).id
    service.store.setStatus(reader, 'working')
    const require = createRequire(join(controllerRoot, 'package.json'))
    const { Client } = require('@modelcontextprotocol/sdk/client/index.js')
    const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js')
    const mcp = new Client({ name: 'Telegram contract fixture', version: '1' })
    try {
      await mcp.connect(new StdioClientTransport({ command: 'pappai', args: ['mcp', '-u', reader], stderr: 'pipe' }))
      const query = await mcp.callTool({ name: 'pappai_help', arguments: helpParams })
      assert.ok(!query.isError)
      assert.deepEqual(JSON.parse(query.content[0].text), JSON.parse(JSON.stringify(help)))
      const status = await mcp.callTool({ name: 'pappai_call', arguments: {
        node: fake, method: 'telegram.bot.getStatus', data: {}
      } })
      assert.deepEqual(JSON.parse(status.content[0].text), { ok: true, state: 'ready' })
      const denied = await mcp.callTool({ name: 'pappai_call', arguments: {
        node: fake, method: 'telegram.bot.reauthorize', data: {}
      } })
      assert.equal(denied.isError, true)
      assert.match(denied.content[0].text, /permission/i)
    } finally {
      await mcp.close()
    }

    const poll = await call(fake, 'telegram.poll.send', { ...input, question: 'Which?', options: ['A', 'B'] }, {}, subscriber)
    assert.equal(poll.poll.anonymous, true)
    assert.deepEqual(poll.poll.options, [{ id: 'opt0', text: 'A' }, { id: 'opt1', text: 'B' }])
    await assert.rejects(call(fake, 'telegram.poll.close', { ...address, topicId: 43 }, {}, subscriber), /permission/i)
    assert.deepEqual(await call(fake, 'telegram.poll.close', address, {}, subscriber), { ok: true })
    await waitFor(() => call(subscriber, readPolls), events => events.some(event => event.closed === true))
    service.controller.publish(fake, { event: 'telegram.poll.updated', data: { ...address, topicId: 43, pollId: '13', totalVoters: 1 } })
    service.controller.publish(fake, { event: 'telegram.poll.updated', data: { ...address, pollId: '12', totalVoters: 2 } })
    const pollEvents = await waitFor(() => call(subscriber, readPolls), events => events.length >= 2)
    assert.deepEqual(pollEvents, [{ ...address, pollId: '12', closed: true }, { ...address, pollId: '12', totalVoters: 2 }])
    const change = { chatId: '-1001234567890', chatType: 'supergroup', botId: '123', previousStatus: 'member',
      status: 'administrator', occurredAt: sentAt }
    service.controller.publish(fake, { event: membership, data: { ...change, chatId: '-1001234567891' } })
    assert.throws(() => service.controller.publish(fake, { event: membership, data: { ...change, topicId: 42 } }), /schema/i)
    service.controller.publish(fake, { event: membership, data: change })
    const membershipEvents = await waitFor(() => call(subscriber, readPolls), events => events.length >= 3)
    assert.deepEqual(membershipEvents, [...pollEvents, change])
    const request = { chatId: change.chatId, chatType: change.chatType, userId: '42', requestedAt: sentAt,
      requestId: '37ef7528-1a13-433e-9f35-0abf161684ce', expiresAt: new Date(Date.parse(sentAt) + 10_000).toISOString() }
    service.controller.publish(fake, { event: joinRequest, data: { ...request, chatId: '-1001234567891' } })
    const { expiresAt, ...incomplete } = request
    assert.throws(() => service.controller.publish(fake, { event: joinRequest, data: incomplete }), /schema/i)
    service.controller.publish(fake, { event: joinRequest, data: request })
    const joinEvents = await waitFor(() => call(subscriber, readPolls), events => events.length >= 4)
    assert.deepEqual(joinEvents, [...membershipEvents, request])
    const memberChange = { chatId: change.chatId, chatType: change.chatType, userId: '42',
      previousStatus: 'left', status: 'member', occurredAt: sentAt }
    service.controller.publish(fake, { event: memberChanged, data: { ...memberChange, userId: '43' } })
    service.controller.publish(fake, { event: memberChanged, data: { ...memberChange, chatId: '-1001234567891' } })
    assert.throws(() => service.controller.publish(fake, { event: memberChanged, data: { ...memberChange, topicId: 42 } }), /schema/i)
    service.controller.publish(fake, { event: memberChanged, data: memberChange })
    const memberEvents = await waitFor(() => call(subscriber, readPolls), events => events.length >= 5)
    assert.deepEqual(memberEvents, [...joinEvents, memberChange])
    const answer = { chatId: request.chatId, userId: request.userId, requestId: request.requestId, action: 'approve' }
    await assert.rejects(call(fake, answerJoinRequest, answer, {}, reader), /permission/i)
    await assert.rejects(call(fake, answerJoinRequest, { ...answer, chatId: '-1001234567891' }, {}, subscriber), /permission/i)
    assert.deepEqual(await call(fake, answerJoinRequest, answer, {}, subscriber), { ok: true })
    const store = await app('History', { file: manifestFile('store.json') }, [readPackage, {
      node: fake, events: { 'telegram.message.created': scoped }, methods: { 'telegram.message.get': scoped }
    }])
    const message = { messageId: 7, sentAt, outgoing: false, kind: 'text' }
    const publish = (from, location) =>
      service.controller.publish(from, { event: 'telegram.message.created', data: { ...location, origin: 'telegram', message } })
    publish(fake, { chatId: '123', topicId: 42 })
    publish(fake, { chatId: '123', topicId: 43 })
    publish(original, { chatId: '123', topicId: 42 })
    const search = botAppId => call(store, 'telegram.history.search', { botAppId, query: 'scoped' })
    const indexed = await waitFor(() => search(fake), value => value.messages.length > 0)
    assert.deepEqual(indexed.messages.map(({ chatId, topicId }) => [chatId, topicId]), [['123', 42]])
    assert.deepEqual((await search(original)).messages, [])
    await call(store, '$.permissions.set', { permissions: [readPackage] })
    assert.equal((await search(fake)).messages.length, 1)

    const status = 'agent.session.status.updated'
    const agent = await app('Synthetic agent', { manifest: { main: { settings: {
      cwd: packageRoot, features: { [status]: { type: 'event', version: '1', description: 'Report session status' } }
    } } } })
    await app('Typing', { file: manifestFile('examples/typing/manifest.json') }, [readPackage, {
      node: agent, events: status
    }, { node: fake, methods: { 'telegram.chat.setAction': scoped } }], {
      agentId: agent, botId: fake, session: 'topic-42', chatId: '123', topicId: '42'
    })
    service.controller.publish(agent, { event: status, data: { session: 'topic-42', status: 'working' } })
    const { sandboxPrivateTmp } = await import(pathToFileURL(join(controllerRoot, 'src/sandbox.ts')))
    const indicator = () => readFile(join(sandboxPrivateTmp(fake), 'typing-action'), 'utf8').catch(() => undefined)
    await waitFor(indicator, state => state === 'typing')
    service.controller.publish(agent, { event: status, data: { session: 'topic-43', status: 'idle' } })
    await delay(100)
    assert.equal(await indicator(), 'typing')
    service.controller.publish(agent, { event: status, data: { session: 'topic-42', status: 'idle' } })
    await waitFor(indicator, state => state === 'cancel')

    await call(fake, '$.app.restart')
    await waitFor(() => call(fake, 'telegram.bot.getStatus').catch(() => undefined), value => value?.state === 'ready')
    const restarted = await pipe(admin, fake, 'telegram.media.stream', address)
    assert.equal(restarted.code, 0, restarted.stderr)
    assert.deepEqual(restarted.stdout, bytes)
    await assert.rejects(call(fake, 'telegram.bot.reauthorize'))
    await waitFor(() => call(fake, '$.app.executors.get'), value => value.snapshot?.active === 0)
    await delay(250)
    assert.equal((await call(fake, '$.app.executors.get')).snapshot.active, 0)
    await waitFor(() => call(fake, 'telegram.bot.getStatus'), value => value.state === 'ready')
  } finally {
    await service.close()
    db.close()
    await rm(directory, { recursive: true, force: true })
  }
})
