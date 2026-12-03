import { randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'

export const tokenLimit = 1024
export const packetLimit = 8192
export const authorizationTimeoutMs = 45_000

export async function readBounded(stream, limit) {
  const chunks = []
  let length = 0
  for await (const chunk of stream) {
    const bytes = Buffer.from(chunk)
    length += bytes.length
    if (length > limit) throw new Error('Input exceeds byte limit')
    chunks.push(bytes)
  }
  return Buffer.concat(chunks, length)
}

export function parseSession(value) {
  if (!value || typeof value !== 'object' || Object.keys(value).length !== 3 ||
      !Number.isInteger(value.apiId) || value.apiId < 1 || value.apiId > 0x7fffffff ||
      typeof value.botId !== 'string' || !/^[1-9][0-9]{0,19}$/.test(value.botId) ||
      typeof value.session !== 'string' || !/^[A-Za-z0-9_-]+={0,2}$/.test(value.session) ||
      value.session.length > 4096) {
    throw new Error('Invalid session response')
  }
  return { apiId: value.apiId, botId: value.botId, session: value.session }
}

export function parseToken(token) {
  if (typeof token !== 'string' || Buffer.byteLength(token) > tokenLimit ||
      !/^[1-9][0-9]{0,19}:[A-Za-z0-9_-]+$/.test(token)) {
    throw new Error('Invalid bot token')
  }
  return token
}

export async function issueSession({ apiId, apiHash, caller, token }, createClient) {
  const numericId = Number(apiId)
  if (typeof apiId !== 'string' || !/^[1-9][0-9]*$/.test(apiId) ||
      !Number.isInteger(numericId) || numericId > 0x7fffffff ||
      typeof apiHash !== 'string' || !apiHash || !caller) {
    throw new Error('Invalid authorizer configuration')
  }
  token = parseToken(token)
  const client = createClient({ apiId: numericId, apiHash, usePfs: true })
  try {
    const bot = await client.signInBot(token)
    if (!bot.isBot || String(bot.id) !== token.split(':', 1)[0]) throw new Error('Unexpected bot identity')
    return parseSession({ apiId: numericId, botId: String(bot.id), session: await client.exportSession() })
  } finally {
    await client.destroy()
  }
}

export function createSessionStore(directory) {
  const target = join(directory, 'session.json')
  return {
    async load() {
      let raw
      try {
        raw = await readFile(target, 'utf8')
      } catch (error) {
        if (error.code === 'ENOENT') return null
        throw error
      }
      const { revoked, ...packet } = JSON.parse(raw)
      if (typeof revoked !== 'boolean') throw new Error('Invalid saved session state')
      return { ...parseSession(packet), revoked }
    },
    async save({ revoked, ...packet }) {
      if (typeof revoked !== 'boolean') throw new Error('Invalid revocation state')
      const session = { ...parseSession(packet), revoked }
      await writePrivateJson(directory, target, session)
    }
  }
}

export async function writePrivateJson(directory, target, value) {
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const temporary = join(directory, randomUUID() + '.tmp')
  try {
    const file = await open(temporary, 'wx', 0o600)
    try {
      await file.writeFile(JSON.stringify(value) + '\n')
      await file.sync()
    } finally {
      await file.close()
    }
    await rename(temporary, target)
  } finally {
    await rm(temporary, { force: true })
  }
}
