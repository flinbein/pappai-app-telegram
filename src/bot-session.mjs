import { parseSession } from './bootstrap.mjs'

const authorizationErrors = new Set([
  'SESSION_REVOKED', 'SESSION_EXPIRED', 'AUTH_KEY_UNREGISTERED', 'AUTH_KEY_INVALID',
  'AUTH_KEY_DUPLICATED', 'USER_DEACTIVATED', 'USER_DEACTIVATED_BAN'
])

export function createBotConnection({ store, requestSession, connect, onStatus = () => {} }) {
  let saved
  let active
  let bot
  let state = 'connecting'
  let operation
  let stopping = false

  const status = () => ({ ok: true, state, ...(bot && { bot }) })
  function move(next) {
    if (state === next) return
    state = next
    if (!stopping) onStatus(status())
  }
  function remember(identity) {
    bot = { userId: String(identity.id), ...(identity.username && { username: identity.username }) }
  }
  async function closeActive() {
    const previous = active
    active = undefined
    if (previous) await previous.close()
  }
  async function revoke() {
    saved = { ...saved, revoked: true }
    move('authorization_required')
    await closeActive()
    await store.save(saved)
  }
  function run(action) {
    if (operation) return operation
    operation = action().finally(() => { operation = undefined })
    return operation
  }
  async function adopt(packet, replace) {
    const candidate = await connect(packet)
    try {
      if (!candidate.bot.isBot || String(candidate.bot.id) !== packet.botId) {
        throw new Error('Unexpected bot identity')
      }
      if (stopping) return false
      if (replace) {
        const state = { ...packet, revoked: false }
        await store.save(state)
        saved = state
      }
      await closeActive()
      await candidate.activate()
      active = candidate
      remember(candidate.bot)
      move('ready')
      candidate.releaseUpdates?.()
      return true
    } finally {
      if (active !== candidate) await candidate.close()
    }
  }
  async function authorize() {
    if (saved === undefined) saved = await store.load()
    const candidate = parseSession(await requestSession())
    if (saved && saved.botId !== candidate.botId) throw new Error('Unexpected bot identity')
    return adopt(candidate, true)
  }
  async function start() {
    return run(async () => {
      if (stopping || active) return
      try {
        if (saved === undefined) saved = await store.load()
        if (!saved) {
          if (state === 'authorization_required') return
          await authorize()
        } else if (saved.revoked) {
          bot = { userId: saved.botId }
          move('authorization_required')
        } else {
          await adopt(saved, false)
        }
      } catch (error) {
        if (saved && authorizationErrors.has(error.text)) {
          await revoke().catch(() => {})
        } else {
          move(saved ? 'reconnecting' : 'authorization_required')
        }
      }
    })
  }
  async function reauthorize() {
    if (stopping || operation) return { ok: false, code: 'authorization_in_progress' }
    return run(async () => {
      if (!active) move('connecting')
      try {
        return await authorize() ? status() : { ok: false, code: 'authorization_failed' }
      } catch {
        move(active ? 'ready' : saved && !saved.revoked ? 'reconnecting' : 'authorization_required')
        return { ok: false, code: 'authorization_failed' }
      }
    })
  }
  async function check() {
    if (operation || stopping) return
    if (!active) return start()
    if (!active.verify) return
    return run(async () => {
      if (active.updateFailed) {
        await closeActive()
        move('reconnecting')
        return
      }
      try {
        const identity = await active.verify()
        if (!identity.isBot || String(identity.id) !== saved.botId) {
          await revoke()
          return
        }
        remember(identity)
        move('ready')
      } catch (error) {
        if (authorizationErrors.has(error.text)) await revoke().catch(() => {})
        else move('reconnecting')
      }
    })
  }
  return {
    status, start, reauthorize, check,
    get messages() { return state === 'ready' ? active?.messages : undefined },
    async stop() {
      stopping = true
      await operation
      await closeActive()
    }
  }
}
