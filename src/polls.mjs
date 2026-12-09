import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { getMarkedPeerId } from '@mtcute/node'
import Long from 'long'
import { writePrivateJson } from './bootstrap.mjs'
import { identifier, parseChatId, peerId, telegramFailure } from './messages.mjs'

const fail = code => ({ ok: false, code })
const addressLimit = 4096
const optionLimit = 12
const updated = 'telegram.poll.updated'
const nativeId = value => Long.isLong(value) && !value.isZero() ? value.toString() : undefined
const voteCount = value => value === 0 || identifier(value)
const validText = (value, limit) => typeof value === 'string' && value.trim().length > 0 && [...value].length <= limit

function optionId(value) {
  if (value instanceof Uint8Array && value.byteLength > 0 && value.byteLength <= 32) {
    return Buffer.from(value).toString('base64url')
  }
}

function ordinary(poll) {
  return poll?._ === 'poll' && !poll.quiz && !poll.openAnswers && !poll.multipleChoice && nativeId(poll.id)
}

function fromMessage(message) {
  const raw = message?.raw
  if (raw?._ !== 'message' || !raw.out || raw.fwdFrom || raw.media?._ !== 'messageMediaPoll') return
  const { poll } = raw.media
  if (ordinary(poll)) return poll
}

function messageAddress({ chatId, topicId, messageId }) {
  return { chatId, messageId, ...(topicId !== undefined && { topicId }) }
}

export async function createPollAddressStore(directory, botId) {
  if (!/^[1-9][0-9]{0,19}$/.test(botId)) throw Error('Invalid bot ID')
  const target = directory && join(directory, 'polls-' + botId + '.json')
  let addresses = new Map()
  if (target) {
    try {
      addresses = new Map(JSON.parse(await readFile(target, 'utf8')))
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }

  let pending = Promise.resolve()
  return {
    async get(id) {
      await pending
      return addresses.get(id)
    },
    remember(id, address) {
      const write = pending.then(async () => {
        const previous = addresses.get(id)
        // Copies of a poll may share its ID. Keep the first confirmed address.
        if (previous && (previous.chatId !== address.chatId || previous.messageId !== address.messageId ||
            previous.topicId !== undefined || address.topicId === undefined)) return
        const next = new Map(addresses)
        next.set(id, address)
        if (next.size > addressLimit) next.delete(next.keys().next().value)
        if (target) await writePrivateJson(directory, target, [...next])
        addresses = next
      })
      pending = write.catch(() => {})
      return write
    }
  }
}

function describePoll(poll) {
  if (!validText(poll.question?.text, 300) || !Array.isArray(poll.answers) ||
      poll.answers.length < 2 || poll.answers.length > optionLimit) return
  const options = poll.answers.map(answer => ({
    id: optionId(answer?.option), text: answer?.text?.text
  }))
  if (options.some(({ id, text }) => !id || !validText(text, 100)) ||
      new Set(options.map(({ id }) => id)).size !== options.length) return
  return { id: nativeId(poll.id), question: poll.question.text, options,
    closed: poll.closed === true, anonymous: poll.publicVoters !== true }
}

function observedResults(raw) {
  if (!Array.isArray(raw?.results)) return
  const results = new Map()
  for (const { option, voters } of raw.results) {
    const id = optionId(option)
    if (id && voteCount(voters)) results.set(id, { optionId: id, voters })
    if (results.size >= optionLimit) break
  }
  if (results.size) return [...results.values()]
}

export function createPollMethods(client, { prepareSend, prepareEdit, completeSend, resolveMessage, randomId, addresses, emit, publish = () => {} }) {
  return {
    async sendPoll(input, context) {
      if (!validText(input?.question, 300) || !Array.isArray(input.options) ||
          input.options.length < 2 || input.options.length > optionLimit ||
          input.options.some(option => !validText(option, 100)) ||
          new Set(input.options.map(option => option.trim())).size !== input.options.length ||
          (input.anonymous !== undefined && typeof input.anonymous !== 'boolean')) return fail('invalid_input')
      const destination = await prepareSend(input)
      if (!destination.ok) return destination
      const media = { type: 'poll', question: input.question, answers: input.options, public: input.anonymous === false }
      let id
      try {
        id = randomId('sendPoll', { ...input, topicId: destination.topicId }, context, media)
      } catch {
        return fail('invalid_input')
      }
      try {
        const timeout = AbortSignal.timeout(20_000)
        const abortSignal = context?.signal ? AbortSignal.any([timeout, context.signal]) : timeout
        abortSignal.throwIfAborted()
        const message = await client.sendMedia(destination.chat, media, { ...destination.options, randomId: id, abortSignal })
        let confirmed
        const result = await completeSend(input, message, destination.topicId, found => { confirmed = found })
        if (!result.ok) return result
        const poll = fromMessage(confirmed)
        const snapshot = poll && describePoll(poll)
        if (!snapshot) return fail('outcome_unknown')
        const address = messageAddress(result.message)
        await addresses.remember(snapshot.id, address)
        publish(confirmed, 'pappai')
        return { ok: true, ...address, poll: snapshot }
      } catch (error) {
        return telegramFailure(error, 'outcome_unknown')
      }
    },
    async closePoll(input, context) {
      const target = await prepareEdit(input)
      if (!target.ok) return target
      const poll = fromMessage(target.found)
      if (!poll) return fail('message_unavailable')
      const id = nativeId(poll.id)
      async function confirmClosed() {
        const current = await resolveMessage(input)
        const checked = current.ok && fromMessage(current.found)
        return checked && nativeId(checked.id) === id && checked.closed ? { ok: true } : fail('outcome_unknown')
      }
      try {
        await addresses.remember(id, messageAddress({ ...input, topicId: target.topicId }))
        if (poll.closed) return { ok: true }
        const peer = await client.resolvePeer(target.chat)
        if (getMarkedPeerId(peer) !== target.chat) return fail('peer_unavailable')
        const timeout = AbortSignal.timeout(20_000)
        const abortSignal = context?.signal ? AbortSignal.any([timeout, context.signal]) : timeout
        abortSignal.throwIfAborted()
        const response = await client.call({
          _: 'messages.editMessage', peer, id: input.messageId,
          media: { _: 'inputMediaPoll', poll: {
            _: 'poll', id: Long.ZERO, hash: Long.ZERO, closed: true,
            question: { _: 'textWithEntities', text: '', entities: [] }, answers: []
          } }
        }, { abortSignal })
        client.handleClientUpdate(response, false)
        if (response.updates?.some(update => update._ === 'updateMessagePoll' &&
            nativeId(update.pollId) === id && nativeId(update.poll?.id) === id && update.poll.closed === true)) {
          return { ok: true }
        }
        return await confirmClosed()
      } catch (error) {
        if (error?.text === 'MESSAGE_NOT_MODIFIED' || error?.text === 'POLL_CLOSED') return confirmClosed()
        return telegramFailure(error, 'outcome_unknown')
      }
    },
    async handleUpdate(update) {
      const pollId = nativeId(update.pollId)
      if (!pollId || (update.poll && ordinary(update.poll) !== pollId)) return
      const chatId = peerId(update.peer)
      const messageId = update.msgId
      const hasNativeAddress = update.peer !== undefined || messageId !== undefined
      if (hasNativeAddress && (parseChatId(chatId) === undefined || !identifier(messageId))) return

      let address = await addresses.get(pollId)
      if (address && hasNativeAddress && (address.chatId !== chatId || address.messageId !== messageId)) return
      if (!address && hasNativeAddress) {
        const resolved = await resolveMessage({ chatId, messageId })
        const poll = resolved.ok && fromMessage(resolved.found)
        if (!poll || nativeId(poll.id) !== pollId) return
        address = messageAddress({ chatId, messageId, topicId: resolved.topicId })
        if (update.topMsgId !== undefined && update.topMsgId !== address.topicId) return
        await addresses.remember(pollId, address)
      }
      if (!address || (update.topMsgId !== undefined && update.topMsgId !== address.topicId)) return

      const results = observedResults(update.results)
      const totalVoters = update.results?.totalVoters
      const state = {
        ...(update.poll && { closed: update.poll.closed === true }),
        ...(voteCount(totalVoters) && { totalVoters }),
        ...(results !== undefined && { results })
      }
      if (Object.keys(state).length) await emit(updated, { ...address, pollId, ...state }, true)
    }
  }
}