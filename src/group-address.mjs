import { peerId } from './messages.mjs'

// Validate native IDs before mapping them into the shared dialog ID space.
// https://core.telegram.org/api/bots/ids
const validId = (value, limit) => Number.isSafeInteger(value) && value > 0 && value <= limit
export const validTelegramUserId = value => validId(value, 0xff_ffff_ffff)

export function telegramUpdateChat(update) {
  try { return update.chat.raw } catch { return }
}

export function telegramGroupAddress(peer, chat) {
  if (peer?._ === 'peerChat' && validId(peer.chatId, 999_999_999_999)) {
    return { chatId: peerId(peer), chatType: 'group' }
  }
  if (peer?._ !== 'peerChannel' || !validId(peer.channelId, 997_852_516_352)) return

  // Broadcast channels and supergroups share a peer constructor.
  if (!['channel', 'channelForbidden'].includes(chat?._) || chat.id !== peer.channelId ||
      chat.megagroup !== true || chat.broadcast || chat.monoforum || chat.gigagroup) return
  return { chatId: peerId(peer), chatType: 'supergroup' }
}
