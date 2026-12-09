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
  ['channelParticipantCreator', 'owner'],
  ['channelParticipantLeft', 'left']
])

function participantStatus(participant, group, botId) {
  // Telegram omits the corresponding participant on join and removal.
  if (participant === undefined) return 'left'
  if (participant?._ === 'channelParticipantLeft' || participant?._ === 'channelParticipantBanned') {
    if (group || participant.peer?._ !== 'peerUser' || participant.peer.userId !== botId) return
    if (participant._ === 'channelParticipantLeft') return 'left'
    if (participant.bannedRights?._ !== 'chatBannedRights') return
    if (participant.bannedRights.viewMessages === true) return 'banned'
    return participant.left === true ? 'left' : 'restricted'
  }
  if (participant?.userId !== botId) return
  return (group ? basicStatuses : supergroupStatuses).get(participant._)
}

export function createBotMembershipHandler(botId, publish) {
  const subject = Number(botId)
  return async update => {
    const raw = update?.raw
    if (!validTelegramUserId(subject) || raw?.userId !== subject || !Number.isSafeInteger(raw.date) || raw.date <= 0) return
    const group = raw._ === 'updateChatParticipant'
    if (!group && raw._ !== 'updateChannelParticipant') return

    const address = group
      ? telegramGroupAddress({ _: 'peerChat', chatId: raw.chatId })
      : telegramGroupAddress({ _: 'peerChannel', channelId: raw.channelId }, telegramUpdateChat(update))
    if (!address) return
    const occurred = new Date(raw.date * 1000)
    const previousStatus = participantStatus(raw.prevParticipant, group, subject)
    const status = participantStatus(raw.newParticipant, group, subject)
    if (Number.isNaN(occurred.getTime()) || !previousStatus || !status || status === previousStatus) return

    await publish('telegram.bot.membershipChanged', {
      ...address, botId, previousStatus, status, occurredAt: occurred.toISOString()
    }, true)
  }
}
