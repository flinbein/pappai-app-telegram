import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { renderManifest } from '../scripts/manifest.mjs'

const apps = ['authorizer', 'bot', 'store', 'actions']
const read = name => JSON.parse(readFileSync(new URL('../' + name + '.json', import.meta.url)))

// The fields pappai v2 accepts; the controller rejects anything else.
const handlerFields = new Set(['run', 'persistent', 'autorun', 'subscriptions', 'concurrency', 'queue', 'timeoutMs',
  'onFailure', 'inheritEnv', 'http'])
const featureFields = new Set(['type', 'handler', 'description', 'doc', 'version', 'readOnly', 'lease', 'schema',
  'streams', 'timeoutMs'])

for (const name of [...apps, 'typing']) {
  test(name + ' renders into a v2 manifest whose features name declared handlers', () => {
    const values = { AUTHORIZER_APP_ID: 'authorizer-node', AGENT_NODE_ID: 'agent', SESSION: 's', BOT_APP_ID: 'bot', CHAT_ID: '-100' }
    const { manifest } = renderManifest(name, values, new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
    assert.deepEqual(Object.keys(manifest).sort(), ['features', 'handlers'])
    assert.doesNotMatch(JSON.stringify(manifest), /@[A-Z_]+@/)
    for (const [id, handler] of Object.entries(manifest.handlers)) {
      for (const key of Object.keys(handler)) assert.ok(handlerFields.has(key), id + '.' + key)
      assert.equal(typeof handler.run.command, 'string', id)
      // The controller reserves the PAPPAI_ prefix and refuses such variables at run time.
      for (const key of Object.keys(handler.run.env ?? {})) assert.doesNotMatch(key, /^PAPPAI_/, id + ' env ' + key)
    }
    for (const [id, feature] of Object.entries(manifest.features)) {
      for (const key of Object.keys(feature)) assert.ok(featureFields.has(key), id + '.' + key)
      if (feature.type === 'method') assert.ok(Object.hasOwn(manifest.handlers, feature.handler), id)
      // A JSON stdout result and a declared stdout stream exclude each other.
      if (feature.streams?.stdout) assert.notEqual(manifest.handlers[feature.handler].run.stdout, 'json', id)
    }
  })
}

test('rendering refuses missing values', () => {
  assert.throws(() => renderManifest('bot'), /AUTHORIZER_APP_ID/)
})

test('the agent catalog documents every method and advertises schemas for JSON results and events', () => {
  for (const name of apps) {
    const { features } = read(name)
    assert.match(features.telegram.doc, /pappai_help/)
    for (const [id, feature] of Object.entries(features)) {
      assert.ok(feature.description && feature.doc, id)
      if (feature.type === 'method') {
        assert.ok(Object.hasOwn(feature.schema ?? {}, 'input'), id)
        if (!feature.streams?.stdout) assert.ok(Object.hasOwn(feature.schema, 'result'), id)
      } else if (feature.type === 'event') {
        assert.ok(Object.hasOwn(feature.schema ?? {}, 'data'), id)
      }
    }
  }
})

test('all help entries report the package version', () => {
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)))
  for (const name of apps) {
    for (const [id, feature] of Object.entries(read(name).features)) assert.equal(feature.version, version, name + ' ' + id)
  }
})

test('every schema compiles under the controller strict draft-07 settings', async () => {
  const { default: Ajv } = await import('ajv')
  // Mirrors pappai v2: draft-07, strict, no formats.
  const ajv = new Ajv({ strict: true, addUsedSchema: false, ownProperties: true })
  for (const name of apps) {
    for (const [id, feature] of Object.entries(read(name).features)) {
      for (const [part, schema] of Object.entries(feature.schema ?? {})) {
        assert.doesNotThrow(() => ajv.compile(schema), name + ' ' + id + ' ' + part)
        ajv.removeSchema(schema)
      }
    }
  }
})

test('topic edit and invite schemas reject empty edits and limited join-request links', async () => {
  const { default: Ajv } = await import('ajv')
  const ajv = new Ajv({ strict: true, ownProperties: true })
  const { features } = read('bot')
  const edit = ajv.compile(features['telegram.topic.edit'].schema.input)
  const invite = ajv.compile(features['telegram.invite.create'].schema.input)
  const chatId = '-1001234567890'
  assert.equal(edit({ chatId, topicId: 5 }), false)
  assert.equal(edit({ chatId, topicId: 5, title: 'New' }), true)
  assert.equal(edit({ chatId, topicId: 5, iconEmojiId: null }), true)
  assert.equal(invite({ chatId, usageLimit: 5, requestNeeded: true }), false)
  assert.equal(invite({ chatId, usageLimit: 5, requestNeeded: false }), true)
  assert.equal(invite({ chatId, requestNeeded: true }), true)
})

// Methods that send messages accept a tag, and events about owned messages return it.
const taggedSends = ['message.send', 'message.sendDice', 'poll.send', 'message.sendMedia', 'message.sendAlbum',
  'message.sendRich', 'message.sendRichFromMessage', 'message.copy', 'message.forward', 'message.sendStream',
  'message.sendRichStream', 'message.sendLocation', 'message.sendVenue', 'message.sendContact']
test('sends accept a tag and events about owned messages carry it', () => {
  const { features } = read('bot')
  for (const name of taggedSends) {
    const feature = features['telegram.' + name]
    if (!feature && ['message.sendLocation', 'message.sendVenue', 'message.sendContact'].includes(name)) continue
    const tag = feature.schema.input.properties.tag
    assert.equal(tag?.maxLength, 64, name)
    assert.equal(tag.pattern, '^[A-Za-z0-9_.:-]+$', name)
  }
  for (const name of ['callback.received', 'message.reactionChanged', 'message.reactionCountsChanged',
    'message.deleted', 'message.edited', 'message.pinChanged']) {
    assert.ok(features['telegram.' + name].schema.data.properties.tag, name)
  }
  assert.ok(features['telegram.message.created'].schema.data.properties.replyToTag)
})
