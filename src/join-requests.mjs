import { randomUUID } from 'node:crypto'
import Long from 'long'
import { telegramGroupAddress, telegramUpdateChat, validTelegramUserId } from './group-address.mjs'
import { peerId, telegramFailure } from './messages.mjs'

const queryLifetime = 10_000
const maxRecentRequests = 4096
const fail = code => ({ ok: false, code })

export function createJoinRequestMethods(client, publish, now = Date.now) {
  const recent = new Map()
  const seen = new Set()

  return {
    async handleUpdate(update) {
      const raw = update?.raw
      if (raw?._ !== 'updateBotChatInviteRequester' || !validTelegramUserId(raw.userId) ||
          !Number.isSafeInteger(raw.qts) || raw.qts <= 0 || !Number.isSafeInteger(raw.date) || raw.date <= 0) return

      const peer = raw.peer
      let chat
      if (peer?._ === 'peerChannel') {
        chat = telegramUpdateChat(update)
        const markedId = peerId(peer)
        if (!chat && markedId) chat = await client.storage.peers.getCompleteById(Number(markedId))
      }
      const address = telegramGroupAddress(peer, chat)
      const requested = new Date(raw.date * 1000)
      if (!address || !Number.isFinite(requested.getTime())) return

      const userId = String(raw.userId)
      const key = `${address.chatId}/${userId}`
      const latest = recent.get(key)
      if (seen.has(raw.qts) || (latest?.qts === raw.qts && !latest.deliveryFailed)) return
      const isLatest = !latest || latest.qts <= raw.qts

      const receivedAt = now()
      const deadline = Math.min(requested.getTime(), receivedAt) + queryLifetime
      const entry = { qts: raw.qts }
      const data = { ...address, userId, requestedAt: requested.toISOString() }
      // Only a Guard Bot query can address one specific request at Telegram.
      // Older recovered updates can arrive after newer live updates.
      if (isLatest && deadline > receivedAt && Long.isLong(raw.queryId) && !raw.queryId.isZero()) {
        entry.pending = { queryId: raw.queryId, requestId: randomUUID(), deadline }
        data.requestId = entry.pending.requestId
        data.expiresAt = new Date(deadline).toISOString()
      }

      if (isLatest) {
        recent.delete(key)
        recent.set(key, entry)
        if (recent.size > maxRecentRequests) recent.delete(recent.keys().next().value)
      }
      seen.add(raw.qts)
      if (seen.size > maxRecentRequests) seen.delete(seen.values().next().value)
      try {
        await publish('telegram.joinRequest.received', data, true)
      } catch (error) {
        seen.delete(raw.qts)
        delete entry.pending
        entry.deliveryFailed = true
        throw error
      }
    },

    async answerJoinRequest(data, context) {
      const { chatId, userId, requestId, action } = data ?? {}
      if (typeof chatId !== 'string' || !/^-[1-9][0-9]{0,15}$/.test(chatId) ||
          typeof userId !== 'string' || !/^[1-9][0-9]{0,19}$/.test(userId) ||
          typeof requestId !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(requestId) ||
          (action !== 'approve' && action !== 'decline')) return fail('invalid_input')

      const entry = recent.get(`${chatId}/${userId}`)
      const pending = entry?.pending
      if (pending?.requestId !== requestId) return fail('request_unavailable')
      const remaining = pending.deadline - now()
      if (remaining <= 0 || context?.signal?.aborted) return fail('request_unavailable')

      // Consume before sending so concurrent answers cannot submit opposite decisions.
      delete entry.pending
      const timeout = AbortSignal.timeout(remaining)
      const abortSignal = context?.signal ? AbortSignal.any([timeout, context.signal]) : timeout
      try {
        const accepted = await client.call({
          _: 'bots.setJoinChatResults', queryId: pending.queryId,
          result: { _: action === 'approve' ? 'joinChatBotResultApproved' : 'joinChatBotResultDeclined' }
        }, { abortSignal, floodSleepThreshold: 0, maxRetryCount: 0 })
        return accepted === true ? { ok: true } : fail('outcome_unknown')
      } catch (error) {
        if (['QUERY_ID_INVALID', 'QUERY_TOO_OLD'].includes(error?.text)) return fail('request_unavailable')
        return telegramFailure(error, 'outcome_unknown')
      }
    }
  }
}
