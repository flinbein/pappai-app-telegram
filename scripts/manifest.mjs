#!/usr/bin/env node
// Prints the input of $.app.configure for one APP of this package: the manifest template with its @NAME@ values filled.
//   node scripts/manifest.mjs bot --set AUTHORIZER_APP_ID=<id> > bot-configure.json
//   pappai call <BOT_APP_ID> '$.app.configure' @bot-configure.json
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const defaults = {
  bot: { DATA_DIRECTORY: '/tmp/pappai-telegram' },
  authorizer: {},
  store: { DATABASE_PATH: '/tmp/pappai-telegram-store/history.sqlite', RETENTION_DAYS: '30' },
  actions: { DATABASE_PATH: '/tmp/pappai-telegram-actions/actions.sqlite', RETENTION_DAYS: '30' },
  typing: { TOPIC_ID: '' }
}
const files = { typing: 'examples/typing/manifest.json' }

export function renderManifest(name, values = {}, root = packageRoot) {
  if (!Object.hasOwn(defaults, name)) throw Error(`Unknown APP ${name}; expected one of ${Object.keys(defaults).join(', ')}`)
  const filled = { NODE: process.execPath, PACKAGE: root, ...defaults[name], ...values }
  const missing = new Set()
  const text = readFileSync(join(root, files[name] ?? name + '.json'), 'utf8').replace(/@([A-Z_]+)@/g, (_, key) => {
    if (!Object.hasOwn(filled, key)) { missing.add(key); return '' }
    return JSON.stringify(String(filled[key])).slice(1, -1)
  })
  if (missing.size) throw Error(`Missing --set ${[...missing].map(key => key + '=…').join(' ')}`)
  return { manifest: JSON.parse(text) }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [name, ...rest] = process.argv.slice(2)
  const values = {}
  for (let i = 0; i < rest.length; i++) {
    const match = rest[i] === '--set' ? /^([A-Z_]+)=(.*)$/s.exec(rest[++i] ?? '') : null
    if (!match) { process.stderr.write('Usage: manifest.mjs bot|authorizer|store|actions|typing [--set NAME=VALUE]...\n'); process.exit(2) }
    values[match[1]] = match[2]
  }
  try { process.stdout.write(JSON.stringify(renderManifest(name, values)) + '\n') }
  catch (error) { process.stderr.write(error.message + '\n'); process.exit(2) }
}
