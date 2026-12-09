import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'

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
        node: botAppId, method: 'telegram.message.get', data, timeoutMs: lookupTimeoutMs
      } })
      if (active.size >= maxLookups) break
    }
  }

  function onRecord(record) {
    if (!record || typeof record !== 'object') return
    if (record.event === created || record.event === edited) {
      store.ingest(record.from, record.data, record.event === edited)
      wake()
    } else if (record.event === deleted || record.event === unresolved) {
      if (record.event === deleted && typeof record.data?.chatId !== 'string') return
      const address = store.remove(record.from, record.event === unresolved ?
        { messageId: record.data?.messageId } : record.data)
      if (address) send({
        id: randomUUID(), method: 'publish', params: { event: 'telegram.history.message.deleted', data: address }
      })
    } else if (typeof record.id === 'string') {
      if (record.method === 'telegram.history.search') send({ id: record.id, result: store.search(record.data) })
      else if (typeof record.method === 'string') send({ id: record.id, error: { message: 'Unknown method' } })
      else finish(record.id, record.result, record.error)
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
        let record
        try { record = JSON.parse(line) } catch { return }
        safely(() => onRecord(record))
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
