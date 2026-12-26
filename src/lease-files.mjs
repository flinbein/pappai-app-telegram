import { createReadStream } from 'node:fs'
import { Readable } from 'node:stream'
import { openSocketRpc } from './process-rpc.mjs'

// files.read and files.write move at most 1 MiB of inline content per request.
export const leaseChunkSize = 1024 * 1024

// Files the caller lent for one call (call.lent). Each operation opens its own connection to the APP's socket and
// switches it to the lease, so it sees exactly the paths the caller lent and nothing of the APP's own files.
export function createLeaseFiles(lent, { open = openSocketRpc } = {}) {
  if (typeof lent !== 'string' || !lent) return null
  async function connect() {
    const rpc = await open()
    try {
      await rpc.request('as', { node: lent })
      return rpc
    } catch (error) {
      rpc.close()
      throw error
    }
  }
  return {
    // A byte stream of a lent file, read in 1 MiB requests.
    read(path, signal) {
      return Readable.from((async function* () {
        const rpc = await connect()
        try {
          for (let offset = 0; ;) {
            signal?.throwIfAborted()
            const { content } = await rpc.request('files.read', { path, offset, length: leaseChunkSize, encoding: 'base64' })
            const bytes = Buffer.from(content, 'base64')
            if (bytes.length) yield bytes
            offset += bytes.length
            if (bytes.length < leaseChunkSize) return
          }
        } finally {
          rpc.close()
        }
      })(), { objectMode: false })
    },
    // Copies a local file to a new lent path; the caller lends the directory that will hold it.
    async writeFrom(path, source, signal) {
      const rpc = await connect()
      let written = 0
      try {
        let mode = 'create'
        for await (const chunk of createReadStream(source, { highWaterMark: leaseChunkSize, signal })) {
          await rpc.request('files.write', { path, mode, content: chunk.toString('base64'), encoding: 'base64' })
          mode = 'append'
          written += chunk.length
        }
        if (mode === 'create') await rpc.request('files.write', { path, mode, content: '' })
        return written
      } finally {
        rpc.close()
      }
    }
  }
}
