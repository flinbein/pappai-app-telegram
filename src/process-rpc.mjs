import { once } from 'node:events'
import { createConnection, Socket } from 'node:net'

// A persistent pappai v2 handler talks to the controller on descriptor 3: calls, events and cancellations arrive as
// JSON lines, and the process answers and sends its own operations on the same channel.
export async function withProcessRpc(run, fd = 3) {
  const socket = new Socket({ fd, readable: true, writable: true })
  // The reader ends pending work if the controller closes or resets the channel.
  socket.on('error', () => {})
  try {
    return await run({ input: socket, output: socket })
  } finally {
    socket.destroy()
  }
}

// Normalizes one line of the channel. A call is {id, method, params: {input, call}}; an event is the notification
// $.event {name, from, data, subscriptionIds}; a cancellation is $.cancel {id}; anything with an id and no method is
// the answer to one of the process's own operations.
export function parseChannelRecord(line) {
  let record
  try { record = JSON.parse(line) } catch { return null }
  if (!record || typeof record !== 'object' || Array.isArray(record)) return null
  if (record.method === '$.event') {
    const { name, from, data, subscriptionIds } = record.params ?? {}
    return typeof name === 'string' ? { kind: 'event', name, from, data, subscriptionIds } : null
  }
  if (record.method === '$.cancel') {
    const id = record.params?.id
    return id === undefined ? null : { kind: 'cancel', id }
  }
  if (record.id === undefined || record.id === null) return null
  if (typeof record.method === 'string') {
    const { input, call } = record.params ?? {}
    return { kind: 'call', id: record.id, method: record.method, input, call: call ?? {} }
  }
  return Object.hasOwn(record, 'error')
    ? { kind: 'reply', id: record.id, error: record.error }
    : { kind: 'reply', id: record.id, result: record.result }
}

// An error answer. Application codes cannot start with pappai., so every code here is telegram.<reason>.
export function errorRecord(id, reason, message) {
  return { id, error: { code: 'telegram.' + reason, message } }
}

// A separate connection to the APP's own socket, for work that must not share the handler channel: acting through a
// lease lent for one call, or finishing work after the channel closed during a stop.
export async function openSocketRpc(socketPath = '/run/pappai/rpc.sock', connect = createConnection) {
  const socket = connect(socketPath)
  socket.on('error', () => {})
  await once(socket, 'connect')
  const pending = new Map()
  let buffer = ''
  let sequence = 0
  socket.setEncoding('utf8')
  socket.on('data', chunk => {
    buffer += chunk
    let end
    while ((end = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, end)
      buffer = buffer.slice(end + 1)
      let record
      try { record = JSON.parse(line) } catch { continue }
      const settle = pending.get(record?.id)
      if (!settle) continue
      pending.delete(record.id)
      settle(record)
    }
  })
  socket.once('close', () => {
    for (const settle of pending.values()) settle({ error: { code: 'telegram.connection_closed', message: 'The pappai socket closed' } })
    pending.clear()
  })
  return {
    request(method, params = {}) {
      if (socket.destroyed) return Promise.reject(Object.assign(Error('The pappai socket closed'), { code: 'telegram.connection_closed' }))
      const id = ++sequence
      return new Promise((resolve, reject) => {
        pending.set(id, record => Object.hasOwn(record, 'error')
          ? reject(Object.assign(Error(record.error?.message ?? 'pappai operation failed'), { code: record.error?.code, data: record.error?.data }))
          : resolve(record.result))
        socket.write(JSON.stringify({ id, method, params }) + '\n')
      })
    },
    close() { socket.destroy() }
  }
}
