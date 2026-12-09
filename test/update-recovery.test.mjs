import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import Long from 'long'
import { createTelegramClient } from '../src/telegram.mjs'

const botId = '42'
const initialState = { _: 'updates.state', pts: 10, qts: 1, date: 1_800_000_000, seq: 2, unreadCount: 0 }
const nextState = { ...initialState, pts: 11, date: initialState.date + 1, seq: 3 }

const testClient = () => createTelegramClient({ apiId: 123, usePfs: false, disableUpdates: false, catchUp: true })

test('a restarted mtcute client requests missed updates from the durable per-bot cursor', { timeout: 10_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'telegram-updates-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const { startRecoveringUpdates } = await import('../src/update-recovery.mjs')
  const calls = []
  const first = testClient()
  const empty = { _: 'updates.differenceEmpty', date: initialState.date, seq: initialState.seq }
  first._client.call = async request => {
    calls.push(request)
    return request._ === 'updates.getState' ? initialState : empty
  }
  const firstCatchUp = catchUpFinished(first)
  try {
    await startRecoveringUpdates(first, { directory, botId, handleUpdate() {} })
    await firstCatchUp
  } finally {
    await first.destroy()
  }
  assert.equal(calls[0]._, 'updates.getState')

  const restarted = testClient()
  const seen = []
  restarted._client.call = async request => {
    assert.deepEqual(request, { _: 'updates.getDifference', pts: 10, qts: 1, date: 1_800_000_000 })
    return {
      _: 'updates.difference', newMessages: [], newEncryptedMessages: [], users: [], chats: [],
      otherUpdates: [{ _: 'updateDeleteMessages', messages: [900], pts: 11, ptsCount: 1 }],
      state: nextState
    }
  }
  const restartedCatchUp = catchUpFinished(restarted)
  const handled = Promise.withResolvers()
  const release = Promise.withResolvers()
  try {
    await startRecoveringUpdates(restarted, {
      directory, botId, rawUpdateTypes: new Set(['updateDeleteMessages']),
      async handleRawUpdate(update) {
        handled.resolve()
        await release.promise
        seen.push([update._, update.messages])
      },
      handleUpdate(update) { seen.push([update.name, update.data.messageIds]) }
    })
    assert.equal(await Promise.race([handled.promise.then(() => 'raw'), restartedCatchUp.then(() => 'finished')]), 'raw')
    assert.deepEqual(seen, [['delete_message', [900]]])
    const before = testClient()
    try {
      const observed = Promise.withResolvers()
      before._client.call = async request => {
        observed.resolve(request)
        return empty
      }
      const beforeCatchUp = catchUpFinished(before)
      await startRecoveringUpdates(before, { directory, botId, handleUpdate() {} })
      assert.deepEqual(await observed.promise, { _: 'updates.getDifference', pts: 10, qts: 1, date: 1_800_000_000 })
      await beforeCatchUp
    } finally {
      release.resolve()
      await before.destroy()
    }
    await restartedCatchUp
    assert.deepEqual(seen, [['delete_message', [900]], ['updateDeleteMessages', [900]]])
  } finally {
    release.resolve()
    await restarted.destroy()
  }

  const next = testClient()
  try {
    const observed = Promise.withResolvers()
    next._client.call = async request => {
      observed.resolve(request)
      return empty
    }
    await startRecoveringUpdates(next, { directory, botId, handleUpdate() {} })
    assert.deepEqual(await observed.promise, { _: 'updates.getDifference', pts: 11, qts: 1, date: 1_800_000_001 })
  } finally {
    await next.destroy()
  }
})

test('a failed delivery leaves its batch replayable from the previous checkpoint', { timeout: 10_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'telegram-updates-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const { startRecoveringUpdates } = await import('../src/update-recovery.mjs')
  const first = testClient()
  const failures = Promise.withResolvers()
  const difference = {
    _: 'updates.difference', newMessages: [], newEncryptedMessages: [], users: [], chats: [],
    otherUpdates: [
      { _: 'updateDeleteMessages', messages: [900], pts: 11, ptsCount: 1 },
      { _: 'updateDeleteMessages', messages: [901], pts: 12, ptsCount: 1 }
    ],
    state: { ...nextState, pts: 12 }
  }
  first._client.call = async request => request._ === 'updates.getState' ? initialState : difference
  const attempted = []
  try {
    await startRecoveringUpdates(first, { directory, botId, handleUpdate(update) {
      attempted.push(...update.data.messageIds)
      throw new Error('Failed to publish')
    }, onFailure: failures.resolve })
    await failures.promise
    assert.deepEqual(attempted, [900])
  } finally {
    await first.destroy()
  }

  const retry = testClient()
  const seen = []
  try {
    retry._client.call = async request => {
      assert.deepEqual(request, { _: 'updates.getDifference', pts: 10, qts: 1, date: 1_800_000_000 })
      return difference
    }
    const finished = catchUpFinished(retry)
    await startRecoveringUpdates(retry, { directory, botId, handleUpdate(update) {
      seen.push(...update.data.messageIds)
    } })
    await finished
    assert.deepEqual(seen, [900, 901])
  } finally {
    await retry.destroy()
  }
})

test('mtcute recovers a known channel with the original access hash and cursor', { timeout: 10_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'telegram-channel-updates-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const { startRecoveringUpdates } = await import('../src/update-recovery.mjs')
  const baseDifference = {
    _: 'updates.difference', newMessages: [], newEncryptedMessages: [], users: [], chats: [], state: nextState
  }
  const first = testClient()
  const accessHash = Long.fromString('7115649427817021138')
  await first.storage.self.storeFrom({ _: 'user', id: 42, bot: true, firstName: 'Test' })
  first._client.call = async request => {
    if (request._ === 'updates.getState') return initialState
    const difference = {
      ...baseDifference,
      otherUpdates: [{ _: 'updateDeleteChannelMessages', channelId: 123, messages: [900], pts: 21, ptsCount: 1 }],
      chats: [{ _: 'channelForbidden', id: 123, title: 'A channel', megagroup: true, accessHash }]
    }
    // Keep the storage side effect of the SDK call wrapper while avoiding network access.
    await first.storage.peers.updatePeersFrom(difference)
    return difference
  }
  const statesBeforeDelivery = []
  try {
    const finished = catchUpFinished(first)
    await startRecoveringUpdates(first, { directory, botId, async handleUpdate() {
      const saved = JSON.parse(await readFile(join(directory, 'updates-42.json'), 'utf8'))
      statesBeforeDelivery.push(saved.state)
    } })
    await finished
    assert.deepEqual(statesBeforeDelivery, [[10, 1, 1_800_000_000, 2]])
  } finally {
    await first.destroy()
  }

  const resumed = testClient()
  await resumed.storage.self.storeFrom({ _: 'user', id: 42, bot: true, firstName: 'Test' })
  const requests = []
  const seen = []
  resumed._client.call = async request => {
    requests.push(request)
    if (requests.length > 2) throw new Error('Unexpected follow-up request')
    if (request._ === 'updates.getDifference') return {
      ...baseDifference,
      otherUpdates: [{ _: 'updateChannelTooLong', channelId: 123, pts: 25 }]
    }
    return {
      _: 'updates.channelDifference', final: true, pts: 25, newMessages: [], users: [], chats: [],
      otherUpdates: [{ _: 'updateDeleteChannelMessages', channelId: 123, messages: [901], pts: 25, ptsCount: 4 }]
    }
  }
  try {
    const finished = catchUpFinished(resumed)
    await startRecoveringUpdates(resumed, { directory, botId, handleUpdate(update) {
      seen.push(...update.data.messageIds)
    } })
    await finished
    assert.deepEqual(requests.map(request => request._), ['updates.getDifference', 'updates.getChannelDifference'])
    assert.equal(requests[1].pts, 21)
    assert.equal(requests[1].channel.channelId, 123)
    assert.equal(requests[1].channel.accessHash.toString(), '7115649427817021138')
    assert.deepEqual(seen, [901])
  } finally {
    await resumed.destroy()
  }
})

function catchUpFinished(client) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Update catch-up did not finish')), 4_000)
    const listener = state => {
      if (state !== 'connected') return
      clearTimeout(timer)
      client.onConnectionState.remove(listener)
      resolve()
    }
    client.onConnectionState.add(listener)
  })
}

test('mtcute recovers both membership event types through the acknowledged event path', { timeout: 10_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'telegram-membership-updates-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const { startRecoveringUpdates } = await import('../src/update-recovery.mjs')
  const { createMembershipHandler } = await import('../src/bot-membership.mjs')
  const client = testClient()
  const seen = []
  const membership = createMembershipHandler(botId, async (event, data, acknowledge) => {
    const saved = JSON.parse(await readFile(join(directory, 'updates-42.json'), 'utf8'))
    seen.push({ event, data, acknowledge, qtsBeforePublish: saved.state[1] })
  })
  client._client.call = async request => {
    if (request._ === 'updates.getState') return initialState
    assert.equal(request._, 'updates.getDifference')
    return {
      _: 'updates.difference', newMessages: [], newEncryptedMessages: [], users: [], chats: [],
      otherUpdates: [{
        _: 'updateChatParticipant', chatId: 51, actorId: 99, userId: 42, date: initialState.date + 1,
        newParticipant: { _: 'chatParticipant', userId: 42 }, qts: 2
      }, {
        _: 'updateChatParticipant', chatId: 51, actorId: 42, userId: 99, date: nextState.date,
        newParticipant: { _: 'chatParticipant', userId: 99 }, qts: 3
      }],
      state: { ...nextState, qts: 3 }
    }
  }
  try {
    const finished = catchUpFinished(client)
    await startRecoveringUpdates(client, { directory, botId, async handleUpdate(update) {
      if (update.name === 'chat_member') await membership(update.data)
    } })
    await finished
    const transition = { chatId: '-51', chatType: 'group', previousStatus: 'left', status: 'member',
      occurredAt: new Date(nextState.date * 1000).toISOString() }
    assert.deepEqual(seen, [
      { event: 'telegram.bot.membershipChanged', acknowledge: true, qtsBeforePublish: 1, data: { ...transition, botId } },
      { event: 'telegram.member.changed', acknowledge: true, qtsBeforePublish: 1, data: { ...transition, userId: '99' } }
    ])
    const saved = JSON.parse(await readFile(join(directory, 'updates-42.json'), 'utf8'))
    assert.equal(saved.state[1], 3)
  } finally {
    await client.destroy()
  }
})

test('a late difference leaves a failed join request publication replayable', { timeout: 10_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'telegram-join-updates-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const { startRecoveringUpdates } = await import('../src/update-recovery.mjs')
  const { createJoinRequestMethods } = await import('../src/join-requests.mjs')
  const client = testClient()
  const seen = []
  const failed = Promise.withResolvers()
  const requestedAt = nextState.date * 1000
  const joins = createJoinRequestMethods(client, async (event, data, acknowledge) => {
    const saved = JSON.parse(await readFile(join(directory, 'updates-42.json'), 'utf8'))
    seen.push({ event, data, acknowledge, qtsBeforePublish: saved.state[1] })
    throw new Error('Controller disconnected')
  }, () => requestedAt + 11_000)
  let differences = 0
  client._client.call = async request => {
    if (request._ === 'updates.getState') return initialState
    assert.equal(request._, 'updates.getDifference')
    if (++differences === 1) return { _: 'updates.differenceEmpty', date: initialState.date, seq: initialState.seq }
    // Let the SDK finish draining its unordered queue while the difference is in flight.
    await new Promise(resolve => setImmediate(resolve))
    return {
      _: 'updates.difference', newMessages: [], newEncryptedMessages: [], users: [], chats: [],
      otherUpdates: [{
        _: 'updateBotChatInviteRequester', peer: { _: 'peerChat', chatId: 51 },
        date: nextState.date, userId: 99, qts: 2, queryId: Long.fromInt(7),
        about: 'Private information', invite: { _: 'chatInvitePublicJoinRequests' }
      }],
      state: { ...nextState, qts: 2 }
    }
  }
  try {
    const finished = catchUpFinished(client)
    await startRecoveringUpdates(client, { directory, botId, onFailure: failed.resolve, async handleUpdate(update) {
      if (update.name === 'bot_chat_join_request') await joins.handleUpdate(update.data)
    } })
    await finished
    // This update references a user absent from the peer cache, so mtcute requests a global difference.
    client._client.updates.handleUpdate({ _: 'updateShort', date: initialState.date, update: {
      _: 'updateBotWidgetCopyQuery', queryId: Long.ONE, userId: 301, data: new Uint8Array(), widgetId: Long.ONE
    } })
    await failed.promise
    assert.deepEqual(seen, [{ event: 'telegram.joinRequest.received', acknowledge: true, qtsBeforePublish: 1,
      data: { chatId: '-51', chatType: 'group', userId: '99', requestedAt: new Date(requestedAt).toISOString() } }])
    const saved = JSON.parse(await readFile(join(directory, 'updates-42.json'), 'utf8'))
    assert.equal(saved.state[1], 1)
  } finally {
    await client.destroy()
  }
})
