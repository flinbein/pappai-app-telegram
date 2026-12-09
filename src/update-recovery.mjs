import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { writePrivateJson } from './bootstrap.mjs'

async function loadCursor(target) {
  try {
    return JSON.parse(await readFile(target, 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

export async function startRecoveringUpdates(client, {
  directory, botId, handleUpdate, rawUpdateTypes, handleRawUpdate, onFailure = () => {}
}) {
  if (!/^[1-9][0-9]{0,19}$/.test(botId)) throw Error('Invalid bot ID')
  const target = join(directory, `updates-${botId}.json`)
  const { updates, provider } = client.storage
  const manager = client._client.updates
  const saved = await loadCursor(target)
  const channelPts = new Map(saved?.channelPts)
  const channelPeers = new Map()
  let savedState = saved?.state
  let revision = 0
  let savedRevision = 0
  for (const peer of saved?.channelPeers ?? []) {
    const dto = { ...peer, complete: Buffer.from(peer.complete, 'base64') }
    await provider.peers.store(dto)
    channelPeers.set(dto.id, dto)
  }

  async function save(state) {
    if (revision === savedRevision && savedState && state.every((value, i) => value === savedState[i])) return
    const snapshotRevision = revision
    const peers = Array.from(channelPeers.values(), peer => ({
      ...peer, complete: Buffer.from(peer.complete).toString('base64')
    }))
    await writePrivateJson(directory, target, { state, channelPts: [...channelPts], channelPeers: peers })
    savedState = state
    savedRevision = snapshotRevision
  }

  let state = savedState
  if (!state) {
    // Establish a baseline before enabling the loop, which catches up from this point.
    const { pts, qts, date, seq } = await client.call({ _: 'updates.getState' },
      { abortSignal: AbortSignal.timeout(15_000) })
    state = [pts, qts, date, seq]
    await save(state)
  }
  if (!Array.isArray(state) || state.length !== 4 || !state.every(Number.isInteger)) {
    throw Error('Invalid stored Telegram update cursor')
  }
  const [pts, qts, date, seq] = state
  await Promise.all([updates.setPts(pts), updates.setQts(qts), updates.setDate(date), updates.setSeq(seq),
    updates.setManyChannelPts(channelPts)])
  await manager._loadUpdatesStorage()

  const storePeer = provider.peers.store.bind(provider.peers)
  provider.peers.store = async peer => {
    await storePeer(peer)
    // Restoring access hashes lets mtcute resolve channels mentioned only by ID in a difference.
    if (peer.id >= -1e12 || peer.isMin) return
    const previous = channelPeers.get(peer.id)
    if (previous && Buffer.from(previous.complete).equals(peer.complete)) return
    channelPeers.set(peer.id, peer)
    revision++
  }
  const storeChannelPts = updates.setManyChannelPts.bind(updates)
  updates.setManyChannelPts = async values => {
    for (const [channelId, value] of values) {
      if (channelPts.get(channelId) === value) continue
      channelPts.set(channelId, value)
      revision++
    }
    await storeChannelPts(values)
  }

  let failed = false
  let pending = Promise.resolve()
  let checkpoint
  function fail() {
    failed = true
    manager.stopLoop()
    onFailure()
  }
  const enqueue = (handler, update) => {
    pending = pending.then(() => {
      if (!failed && !manager.client.destroyed) return handler(update)
    }).catch(fail)
  }
  client.onUpdate.add(update => enqueue(handleUpdate, update))
  if (handleRawUpdate) client.onRawUpdate.add(({ update }) => {
    if (rawUpdateTypes.has(update._)) enqueue(handleRawUpdate, update)
  })

  // mtcute emits update handlers synchronously. Its per-batch save is the first point
  // where all handlers for that cursor have been scheduled and can be awaited together.
  // Other SDK storage saves can occur within a handler's own Telegram RPC.
  const saveUpdates = manager._saveUpdatesStorage.bind(manager)
  manager._saveUpdatesStorage = async (...args) => {
    await pending
    if (failed || manager.client.destroyed) return
    // A difference can advance the cursor before queued updates reach the next loop tick.
    if (manager.pendingPtsUpdates.length || manager.pendingPtsUpdatesPostponed.length ||
        manager.pendingUnorderedUpdates.length) return
    checkpoint = (async () => {
      await saveUpdates(...args)
      await save(await updates.getState())
    })().catch(fail)
    await checkpoint
  }
  await client.startUpdatesLoop()
  return async () => {
    await pending
    await checkpoint
  }
}
