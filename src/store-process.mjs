import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import { errorRecord, parseChannelRecord } from './process-rpc.mjs'

const lookupTimeoutMs = 15_000
const maxLookups = 8
const created = 'telegram.message.created'
const edited = 'telegram.message.edited'
const deleted = 'telegram.message.deleted'
const unresolved = 'telegram.message.deletedUnresolved'

export async function runStoreProcess({ store, input, output }) {
  const lines = createInterface({ input, crlfDelay: Infinity })
  const requests = new Map()
  const active = new Set()
  let stopping = false
  let fatal
  let poll
  const send = record => output.write(JSON.stringify(record) + '\n')
  const stop = () => lines.close()

  function safely(action) {
    if (stopping) return
    try { action() }
    catch (error) { fatal = error; stop() }
  }

  function finish(id, result, error) {
    const request = requests.get(id)
    if (!request) return
    requests.delete(id)
    clearTimeout(request.timer)
    active.delete(request.job.job)
    store.complete(request.job, result, error)
    wake()
  }

  function wake() {
    if (active.size >= maxLookups) return
    for (const job of store.due(maxLookups * 2)) {
      if (active.has(job.job)) continue
      const { botAppId, job: revision, ...data } = job
      const id = randomUUID()
      const timer = setTimeout(() => safely(() => finish(id)), lookupTimeoutMs + 5000)
      active.add(revision)
      requests.set(id, { job, timer })
      send({ id, method: 'call', params: {
        node: botAppId, method: 'telegram.message.get', input: data
      } })
      if (active.size >= maxLookups) break
    }
  }

  function onRecord(record) {
    if (record.kind === 'event') {
      const { name, from, data } = record
      if (name === created || name === edited) {
        store.ingest(from, data, name === edited)
        wake()
      } else if (name === deleted || name === unresolved) {
        if (name === deleted && typeof data?.chatId !== 'string') return
        const address = store.remove(from, name === unresolved ? { messageId: data?.messageId } : data)
        if (address) send({
          id: randomUUID(), method: 'publish', params: { event: 'telegram.history.message.deleted', data: address }
        })
      }
    } else if (record.kind === 'call') {
      if (record.method === 'telegram.history.search') send({ id: record.id, result: store.search(record.input) })
      else send(errorRecord(record.id, 'unknown_method', 'Unknown method ' + record.method))
    } else if (record.kind === 'reply') {
      finish(record.id, record.result, record.error)
    }
  }

  input.once('close', stop)
  lines.on('error', stop)
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  try {
    await new Promise(resolve => {
      lines.once('close', () => { stopping = true; resolve() })
      lines.on('line', line => {
        const record = parseChannelRecord(line)
        if (record) safely(() => onRecord(record))
      })
      poll = setInterval(() => safely(wake), 1000)
      safely(wake)
    })
  } finally {
    clearInterval(poll)
    for (const request of requests.values()) clearTimeout(request.timer)
    input.off('close', stop)
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
  }
  if (fatal) throw fatal
}
