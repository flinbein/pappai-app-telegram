import { getMarkedPeerId } from '@mtcute/node'
import { parseChatId, telegramFailure } from './messages.mjs'

const fail = code => ({ ok: false, code })
const forbidden = /^(?:CHAT_ADMIN_REQUIRED|RIGHT_FORBIDDEN|CHAT_WRITE_FORBIDDEN)$/

function expiry(value) {
  if (value === undefined) return null
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(value)) return
  const seconds = Math.floor(Date.parse(value) / 1000)
  return Number.isSafeInteger(seconds) && seconds > Date.now() / 1000 && seconds <= 0x7fffffff ? seconds : undefined
}

export function createInviteMethods(client) {
  return {
    async createInvite(input) {
      const chat = parseChatId(input?.chatId)
      const { title, usageLimit, requestNeeded } = input ?? {}
      const expireDate = expiry(input?.expiresAt)
      if (chat === undefined || expireDate === undefined ||
          (title !== undefined && (typeof title !== 'string' || [...title].length > 32)) ||
          (usageLimit !== undefined && (!Number.isInteger(usageLimit) || usageLimit < 1 || usageLimit > 99999)) ||
          (requestNeeded !== undefined && typeof requestNeeded !== 'boolean') ||
          // Telegram does not combine a usage limit with join requests.
          (usageLimit !== undefined && requestNeeded === true)) return fail('invalid_input')
      let peer
      try {
        peer = await client.resolvePeer(chat)
        if (getMarkedPeerId(peer) !== chat) return fail('peer_unavailable')
      } catch (error) {
        return telegramFailure(error, 'peer_unavailable')
      }
      let invite
      try {
        invite = await client.call({
          _: 'messages.exportChatInvite', peer,
          ...(title !== undefined && { title }), ...(expireDate !== null && { expireDate }),
          ...(usageLimit !== undefined && { usageLimit }), ...(requestNeeded === true && { requestNeeded: true })
        })
      } catch (error) {
        if (forbidden.test(error?.text ?? '')) return fail('telegram_forbidden')
        return telegramFailure(error, 'outcome_unknown')
      }
      if (invite?._ !== 'chatInviteExported' || typeof invite.link !== 'string' || !invite.link) return fail('outcome_unknown')
      return {
        ok: true, chatId: input.chatId, link: invite.link,
        ...(typeof invite.title === 'string' && invite.title && { title: invite.title }),
        ...(Number.isInteger(invite.expireDate) && { expiresAt: new Date(invite.expireDate * 1000).toISOString() }),
        ...(Number.isInteger(invite.usageLimit) && { usageLimit: invite.usageLimit }),
        requestNeeded: invite.requestNeeded === true
      }
    }
  }
}
