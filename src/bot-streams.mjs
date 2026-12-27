import { once } from 'node:events'
import { lstat, unlink } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createConnection } from 'node:net'
import { runMessageStream } from './media-send.mjs'

const downloadMethod = 'telegram.media.stream'
export const botStreamSocket = '/tmp/pappai-telegram/streams.sock'

export async function startBotStreamServer({ socketPath, getMessages, getAppId, leaseFiles = () => null, owners }) {
  if (process.platform !== 'win32') {
    const previous = await lstat(socketPath).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    if (previous) {
      if (!previous.isSocket()) throw Error('Bot stream path is not a socket')
      // A runner restart can kill the previous process before it unlinks the socket.
      const probe = createConnection(socketPath)
      try {
        await once(probe, 'connect')
        throw Error('Bot stream socket is already active')
      } catch (error) {
        if (error.code !== 'ECONNREFUSED') throw error
      } finally {
        probe.destroy()
      }
      await unlink(socketPath)
    }
  }
  const server = createServer(async (input, output) => {
    const cancel = new AbortController()
    output.once('close', () => cancel.abort())
    const { signal } = cancel
    try {
      if (input.method !== 'POST' || input.url !== '/stream') {
        output.writeHead(404).end()
        return
      }
      const call = JSON.parse(Buffer.from(input.headers['pappai-call'], 'base64url'))
      const { method, data, callId, callerId, lease, lent } = call
      if (typeof method !== 'string' || typeof callId !== 'string' || !callId ||
          typeof callerId !== 'string' || !callerId) {
        output.writeHead(400).end()
        return
      }
      const messages = getMessages()
      if (method === downloadMethod) {
        output.setHeader('content-type', 'application/octet-stream')
        const result = await messages?.media.stream(data, { output, signal })
        if (result?.ok && !signal.aborted) output.end()
        else if (!output.headersSent && !output.destroyed) output.writeHead(503).end()
        else output.destroy()
        return
      }
      const result = await runMessageStream({
        method, data, callId, callerId, signal, input,
        files: leaseFiles(lent), getAppId
      }, messages)
      if (method === 'telegram.message.sendStream' || method === 'telegram.message.sendRichStream') owners?.recordResult(result, callerId, lease, data?.tag)
      if (!signal.aborted) output.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result) + '\n')
    } catch {
      if (!output.headersSent && !output.destroyed) output.writeHead(500).end()
      else output.destroy()
    }
  })
  // Each trigger owns a separate request. A stalled header or body must release the socket.
  server.headersTimeout = 10_000
  server.requestTimeout = 35_000
  server.maxRequestsPerSocket = 1
  server.listen(socketPath)
  await once(server, 'listening')
  return server
}