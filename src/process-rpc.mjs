import { once } from 'node:events'
import { createConnection } from 'node:net'

export async function withProcessRpc(run, socketPath = process.env.PAPPAI_PROCESS_SOCKET) {
  if (!socketPath) throw Error('Process RPC socket is unavailable')
  const socket = createConnection(socketPath)
  // The reader ends pending work if the controller closes or resets the connection.
  socket.on('error', () => {})
  try {
    await once(socket, 'connect')
    return await run({ input: socket, output: socket })
  } finally {
    socket.destroy()
  }
}