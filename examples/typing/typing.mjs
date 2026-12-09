import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'
import { withProcessRpc } from '../../src/process-rpc.mjs'

const refreshMs = 4000
const callTimeoutMs = 10000
const eventName = 'agent.session.status.updated'

function parseConfig({ agentId, botId, session, chatId, topicId }) {
  const nodeId = value => typeof value === 'string' && /^[-_a-zA-Z0-9]+$/.test(value)
  const topic = topicId === undefined || topicId === '' ? undefined : Number(topicId)
  if (!nodeId(agentId) || !nodeId(botId) || typeof session !== 'string' || !session || session.length > 4096 || typeof chatId !== 'string' ||
      !/^-?[1-9][0-9]{0,15}$/.test(chatId) || !Number.isSafeInteger(Number(chatId)) ||
      (topic !== undefined && (String(topic) !== String(topicId) || !Number.isInteger(topic) ||
        topic < 1 || topic > 0x7fffffff))) throw Error('Invalid typing configuration')
  return { agentId, botId, session, address: { chatId, ...(topic !== undefined && { topicId: topic }) } }
}

export async function runTypingProcess({ input, output, config, timers = { setTimeout, clearTimeout } }) {
  const { agentId, botId, session, address } = parseConfig(config)
  const lines = createInterface({ input, crlfDelay: Infinity })
  let status
  let revision = 0
  let due = false
  let refresh
  let pending

  function finishCall(id) {
    if (pending?.id !== id) return
    timers.clearTimeout(pending.deadline)
    pending = undefined
    dispatch()
  }

  function dispatch() {
    if (pending || !due) return
    due = false
    const id = randomUUID()
    const currentRevision = revision
    pending = { id, deadline: timers.setTimeout(() => finishCall(id), callTimeoutMs + 1000) }
    if (status === 'working') {
      refresh = timers.setTimeout(() => {
        if (revision !== currentRevision) return
        due = true
        dispatch()
      }, refreshMs)
    }
    const data = { ...address, action: status === 'working' ? 'typing' : 'cancel' }
    output.write(JSON.stringify({ id, method: 'call', params: {
      node: botId, method: 'telegram.chat.setAction', data, timeoutMs: callTimeoutMs
    } }) + '\n')
  }

  lines.on('line', line => {
    let record
    try { record = JSON.parse(line) } catch { return }
    if (record?.event === eventName && record.from === agentId && record.data?.session === session) {
      const next = record.data?.status
      if ((next === 'working' || next === 'idle') && next !== status) {
        status = next
        revision++
        due = true
        timers.clearTimeout(refresh)
        dispatch()
      }
      return
    }
    if (typeof record?.id === 'string' && (Object.hasOwn(record, 'result') || Object.hasOwn(record, 'error'))) {
      finishCall(record.id)
    }
  })
  const stop = () => lines.close()
  input.once('close', stop)
  lines.on('error', stop)
  await new Promise(resolve => lines.once('close', resolve))
  input.off('close', stop)
  revision++
  timers.clearTimeout(refresh)
  if (pending) timers.clearTimeout(pending.deadline)
  pending = undefined
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await withProcessRpc(rpc => runTypingProcess({ ...rpc, config: {
      session: process.env.AGENT_SESSION,
      agentId: process.env.AGENT_NODE_ID,
      botId: process.env.TELEGRAM_BOT_APP_ID,
      chatId: process.env.TELEGRAM_CHAT_ID,
      topicId: process.env.TELEGRAM_TOPIC_ID
    } }))
  } catch {
    process.stderr.write('Telegram typing example could not start. Check its APP options.\n')
    process.exitCode = 1
  }
}
