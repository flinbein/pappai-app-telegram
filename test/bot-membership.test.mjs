import assert from 'node:assert/strict'
import test from 'node:test'
import { ChatMemberUpdate, PeersIndex } from '@mtcute/node'
import { createMembershipHandler } from '../src/bot-membership.mjs'

const botId = 42
const chatId = 51
const channelId = 1234567890
const date = 1760000000
const group = { _: 'chat', id: chatId, title: 'Test' }
const supergroup = { _: 'channel', id: channelId, megagroup: true, title: 'Test' }
const member = { _: 'chatParticipant', userId: botId }
const administrator = { _: 'chatParticipantAdmin', userId: botId }
const botPeer = { _: 'peerUser', userId: botId }
const joined = { _: 'channelParticipantSelf', userId: botId }
const admin = { _: 'channelParticipantAdmin', userId: botId }
const blocked = { _: 'channelParticipantBanned', peer: botPeer, left: true,
  bannedRights: { _: 'chatBannedRights', viewMessages: true } }
const restricted = { ...blocked, left: false, bannedRights: { _: 'chatBannedRights', sendMessages: true } }

function typed(update, peer) {
  return new ChatMemberUpdate(update, PeersIndex.from({ chats: peer ? [peer] : [] }))
}

function published(id, chatType, previousStatus, status) {
  return ['telegram.bot.membershipChanged', {
    chatId: id, chatType, botId: String(botId), previousStatus, status,
    occurredAt: new Date(date * 1000).toISOString()
  }, true]
}

test('basic-group joins, role changes and removal use the bot as subject', async () => {
  const events = []
  const handle = createMembershipHandler(String(botId), (...event) => events.push(event))
  const update = { _: 'updateChatParticipant', chatId, date, actorId: 99, userId: botId }
  for (const [prevParticipant, newParticipant] of [[undefined, member], [member, administrator],
    [administrator, member], [member, undefined]]) {
    await handle(typed({ ...update, prevParticipant, newParticipant }, group))
  }
  assert.deepEqual(events, [
    published('-51', 'group', 'left', 'member'),
    published('-51', 'group', 'member', 'administrator'),
    published('-51', 'group', 'administrator', 'member'),
    published('-51', 'group', 'member', 'left')
  ])
})

test('supergroup events distinguish promotion, restriction, ban and unban', async () => {
  const events = []
  const handle = createMembershipHandler(String(botId), (...event) => events.push(event))
  const update = { _: 'updateChannelParticipant', channelId, date, actorId: 99, userId: botId }
  for (const [prevParticipant, newParticipant] of [[joined, admin], [admin, restricted],
    [restricted, blocked], [blocked, { _: 'channelParticipantLeft', peer: botPeer }]]) {
    const peer = newParticipant.left ? { _: 'channelForbidden', id: channelId, megagroup: true } : supergroup
    await handle(typed({ ...update, prevParticipant, newParticipant }, peer))
  }
  assert.deepEqual(events, [
    published('-1001234567890', 'supergroup', 'member', 'administrator'),
    published('-1001234567890', 'supergroup', 'administrator', 'restricted'),
    published('-1001234567890', 'supergroup', 'restricted', 'banned'),
    published('-1001234567890', 'supergroup', 'banned', 'left')
  ])
})

test('a banned-participant entry without any restriction counts as a member', async () => {
  const events = []
  const handle = createMembershipHandler(String(botId), (...event) => events.push(event))
  const update = { _: 'updateChannelParticipant', channelId, date, actorId: 99, userId: botId }
  const unrestricted = { ...restricted, bannedRights: { _: 'chatBannedRights', untilDate: 0 } }
  await handle(typed({ ...update, prevParticipant: restricted, newParticipant: unrestricted }, supergroup))
  assert.deepEqual(events, [published('-1001234567890', 'supergroup', 'restricted', 'member')])
})

test('ignores unsupported chats, contradictory identities and unchanged status', async () => {
  const handle = createMembershipHandler(String(botId), () => assert.fail('Unexpected membership event'))
  const update = { _: 'updateChannelParticipant', channelId, date, actorId: botId, userId: botId,
    prevParticipant: joined, newParticipant: admin }
  await handle(typed({ ...update, userId: 99 }, supergroup))
  await handle(typed(update, { ...supergroup, megagroup: undefined, broadcast: true }))
  await handle(typed(update, { ...supergroup, monoforum: true }))
  await handle(typed(update))
  await handle(typed({ ...update, newParticipant: { ...admin, userId: 99 } }, supergroup))
  await handle(typed({ ...update, prevParticipant: { ...admin, rank: 'old' } }, supergroup))
  await handle(typed({ ...update, newParticipant: { _: 'unknownParticipant' } }, supergroup))
  await handle(typed({ ...update, date: 0 }, supergroup))
  const invalidChatId = 1234567890123
  await handle(typed({ _: 'updateChatParticipant', chatId: invalidChatId, userId: botId,
    date, newParticipant: member }, { ...group, id: invalidChatId }))
  const invalidChannelId = 1002147483649
  await handle(typed({ ...update, channelId: invalidChannelId }, { ...supergroup, id: invalidChannelId }))
})

test('a participant joining or leaving a basic group gets a separate event', async () => {
  const events = []
  const handle = createMembershipHandler(String(botId), (...event) => events.push(event))
  const userId = 99
  const participant = { _: 'chatParticipant', userId }
  const update = { _: 'updateChatParticipant', chatId, date, actorId: botId, userId,
    invite: { _: 'chatInviteExported', link: 'secret' } }
  await handle(typed({ ...update, newParticipant: participant }, group))
  await handle(typed({ ...update, prevParticipant: participant }, group))
  assert.deepEqual(events, [
    memberEvent('-51', 'group', userId, 'left', 'member'),
    memberEvent('-51', 'group', userId, 'member', 'left')
  ])
})

test('a supergroup event verifies the participant and distinguishes roles, restrictions and bans', async () => {
  const events = []
  const userId = 99
  const handle = createMembershipHandler(String(botId), (...event) => events.push(event),
    id => id === -1001234567890 ? supergroup : undefined)
  const participant = { _: 'channelParticipant', userId }
  const promoted = { ...admin, userId }
  const peer = { _: 'peerUser', userId }
  const limited = { ...restricted, peer }
  const banned = { ...blocked, peer }
  const update = { _: 'updateChannelParticipant', channelId, date, actorId: botId, userId }
  await handle(typed({ ...update, userId: botId, prevParticipant: joined, newParticipant: admin }))
  await handle(typed({ ...update, prevParticipant: participant, newParticipant: promoted }))
  await handle(typed({ ...update, prevParticipant: promoted, newParticipant: limited }, supergroup))
  await handle(typed({ ...update, prevParticipant: limited, newParticipant: banned }, supergroup))
  await handle(typed({ ...update, prevParticipant: banned, newParticipant: undefined }, supergroup))
  await handle(typed({ ...update, prevParticipant: banned, newParticipant: promoted }, { ...supergroup, broadcast: true }))
  await handle(typed({ ...update, prevParticipant: participant, newParticipant: blocked }, supergroup))
  await handle(typed({ ...update, prevParticipant: { ...joined, userId }, newParticipant: promoted }, supergroup))
  await handle(typed({ ...update, prevParticipant: participant, newParticipant: { ...promoted, self: true } }, supergroup))
  await handle(typed({ ...update, prevParticipant: promoted, newParticipant: { ...promoted, rank: 'new' } }, supergroup))
  assert.deepEqual(events, [
    memberEvent('-1001234567890', 'supergroup', userId, 'member', 'administrator'),
    memberEvent('-1001234567890', 'supergroup', userId, 'administrator', 'restricted'),
    memberEvent('-1001234567890', 'supergroup', userId, 'restricted', 'banned'),
    memberEvent('-1001234567890', 'supergroup', userId, 'banned', 'left')
  ])
})

function memberEvent(chatId, chatType, userId, previousStatus, status) {
  return ['telegram.member.changed', {
    chatId, chatType, userId: String(userId), previousStatus, status,
    occurredAt: new Date(date * 1000).toISOString()
  }, true]
}

test('restrictions equal to the chat defaults count as membership', async () => {
  const events = []
  const userId = 99
  const handle = createMembershipHandler(String(botId), (...event) => events.push(event))
  const defaults = { _: 'chatBannedRights', editRank: true, pinMessages: false, untilDate: 2147483647 }
  const chat = { ...supergroup, defaultBannedRights: defaults }
  const peer = { _: 'peerUser', userId }
  const entry = rights => ({ _: 'channelParticipantBanned', peer, left: false, bannedRights: { _: 'chatBannedRights', ...rights } })
  const update = { _: 'updateChannelParticipant', channelId, date, actorId: botId, userId }
  await handle(typed({ ...update, prevParticipant: { _: 'channelParticipant', userId },
    newParticipant: entry({ editRank: true, pinMessages: true }) }, chat))
  await handle(typed({ ...update, prevParticipant: entry({ editRank: true, pinMessages: true }),
    newParticipant: entry({ editRank: true, pinMessages: false }) }, chat))
  assert.deepEqual(events, [
    memberEvent('-1001234567890', 'supergroup', userId, 'member', 'restricted'),
    memberEvent('-1001234567890', 'supergroup', userId, 'restricted', 'member')
  ])
})
