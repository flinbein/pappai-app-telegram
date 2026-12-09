import { peerId } from './messages.mjs'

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

// Telegram validates native IDs before mapping them into the shared dialog ID space.
// https://core.telegram.org/api/bots/ids
const maxUserId = 0xff_ffff_ffff
const maxGroupId = 999_999_999_999
const maxSupergroupId = 997_852_516_352
const validId = (value, limit) => Number.isSafeInteger(value) && value > 0 && value <= limit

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
    if (!validId(subject, maxUserId) || raw?.userId !== subject || !Number.isSafeInteger(raw.date) || raw.date <= 0) return
    const group = raw._ === 'updateChatParticipant'
    if (!group && raw._ !== 'updateChannelParticipant') return

    const id = group ? raw.chatId : raw.channelId
    if (!validId(id, group ? maxGroupId : maxSupergroupId)) return
    if (!group) {
      // The update constructor is also used for broadcast channels. Check its
      // trusted peer metadata, including a forbidden peer after removal.
      let chat
      try { chat = update.chat.raw } catch { return }
      if (!['channel', 'channelForbidden'].includes(chat?._) || chat.id !== id ||
          chat.megagroup !== true || chat.broadcast || chat.monoforum || chat.gigagroup) return
    }

    const chatId = peerId(group ? { _: 'peerChat', chatId: id } : { _: 'peerChannel', channelId: id })
    if (!chatId) return
    const occurred = new Date(raw.date * 1000)
    const previousStatus = participantStatus(raw.prevParticipant, group, subject)
    const status = participantStatus(raw.newParticipant, group, subject)
    if (Number.isNaN(occurred.getTime()) || !previousStatus || !status || status === previousStatus) return

    await publish('telegram.bot.membershipChanged', {
      chatId, chatType: group ? 'group' : 'supergroup',
      botId, previousStatus, status, occurredAt: occurred.toISOString()
    }, true)
  }
}