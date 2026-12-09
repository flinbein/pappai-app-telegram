import { request } from 'node:http'
import { addAbortSignal, Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { pathToFileURL } from 'node:url'
import { readBounded } from './bootstrap.mjs'
import { botStreamSocket } from './bot-streams.mjs'
import { messageStreamLimit } from './media-send.mjs'

export async function runStreamWorker({ socketPath = botStreamSocket, call, input, output, signal }) {
  const download = call.method === 'telegram.media.stream'
  let body
  if (!download) {
    try {
      const deadline = AbortSignal.timeout(30_000)
      body = await readBounded(addAbortSignal(signal ? AbortSignal.any([signal, deadline]) : deadline, input), messageStreamLimit)
    } catch {
      await writeResult(output, '{"ok":false,"code":"invalid_input"}\n')
      return 1
    }
  }
  try {
    const response = await new Promise((resolve, reject) => {
      const connection = request({
        socketPath, path: '/stream', method: 'POST', agent: false, signal,
        headers: { 'pappai-call': Buffer.from(JSON.stringify(call)).toString('base64url') }
      }, resolve)
      connection.once('error', reject)
      connection.end(body)
    })
    if (response.statusCode !== 200) {
      response.resume()
      return 1
    }
    if (download) {
      await pipeline(response, output, { end: false, signal })
      return 0
    }
    const result = await readBounded(response, 1024 * 1024)
    const parsed = JSON.parse(result)
    await writeResult(output, result)
    return parsed.ok ? 0 : 1
  } catch (error) {
    if (!download && ['ENOENT', 'ECONNREFUSED'].includes(error.code)) {
      await writeResult(output, '{"ok":false,"code":"not_ready"}\n')
    }
    return 1
  }
}

function writeResult(output, result) {
  return pipeline(Readable.from([result]), output, { end: false })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [, , method, callId, callerId, data] = process.argv
    process.exitCode = await runStreamWorker({
      call: { method, callId, callerId, data: JSON.parse(data) }, input: process.stdin, output: process.stdout
    })
  } catch {
    process.exitCode = 1
  }
}