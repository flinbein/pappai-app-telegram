import { telegramGroupAddress, telegramUpdateChat, validTelegramUserId } from './group-address.mjs'

const basicStatuses = new Map([
  ['chatParticipant', 'member'],
  ['chatParticipantAdmin', 'administrator'],
  ['chatParticipantCreator', 'owner']
])
const supergroupStatuses = new Map([
  ['channelParticipant', 'member'],
  ['channelParticipantSelf', 'member'],
  ['channelParticipantAdmin', 'administrator'],
  ['channelParticipantCreator', 'owner']
])

function participantStatus(participant, group, userId, isSelf, defaults) {
  // Telegram omits the corresponding participant on join and removal.
  if (participant === undefined) return 'left'
  if (participant?._ === 'channelParticipantLeft' || participant?._ === 'channelParticipantBanned') {
    if (group || participant.peer?._ !== 'peerUser' || participant.peer.userId !== userId) return
    if (participant._ === 'channelParticipantLeft') return 'left'
    if (participant.bannedRights?._ !== 'chatBannedRights') return
    if (participant.bannedRights.viewMessages === true) return 'banned'
    if (participant.left === true) return 'left'
    // Telegram keeps an entry after restrictions are lifted; rights the whole chat denies are no restriction.
    const denied = Object.entries(participant.bannedRights).some(([name, value]) =>
      name !== '_' && name !== 'untilDate' && value === true && defaults?.[name] !== true)
    return denied ? 'restricted' : 'member'
  }
  if (participant?.userId !== userId) return
  if (!isSelf && (participant._ === 'channelParticipantSelf' ||
      (participant._ === 'channelParticipantAdmin' && participant.self === true))) return
  return (group ? basicStatuses : supergroupStatuses).get(participant._)
}

export function createMembershipHandler(botId, publish, getCachedChat) {
  const self = Number(botId)
  return async update => {
    const raw = update?.raw
    const userId = raw?.userId
    if (!validTelegramUserId(self) || !validTelegramUserId(userId) || !Number.isSafeInteger(raw.date) || raw.date <= 0) return
    const group = raw._ === 'updateChatParticipant'
    if (!group && raw._ !== 'updateChannelParticipant') return

    const isSelf = userId === self
    const occurred = new Date(raw.date * 1000)
    const chat = group ? undefined : telegramUpdateChat(update) ?? await getCachedChat?.(Number('-100' + raw.channelId))
    const defaults = chat?.defaultBannedRights?._ === 'chatBannedRights' ? chat.defaultBannedRights : undefined
    const previousStatus = participantStatus(raw.prevParticipant, group, userId, isSelf, defaults)
    const status = participantStatus(raw.newParticipant, group, userId, isSelf, defaults)
    if (Number.isNaN(occurred.getTime()) || !previousStatus || !status || status === previousStatus) return

    const peer = group ? { _: 'peerChat', chatId: raw.chatId } : { _: 'peerChannel', channelId: raw.channelId }
    // Keep bot membership based on the chat metadata bundled with the update.
    const address = await telegramGroupAddress(update, peer, isSelf ? undefined : getCachedChat)
    if (!address) return
    const change = { ...address, previousStatus, status, occurredAt: occurred.toISOString() }
    if (isSelf) {
      await publish('telegram.bot.membershipChanged', { ...change, botId }, true)
    } else {
      await publish('telegram.member.changed', { ...change, userId: String(userId) }, true)
    }
  }
}
