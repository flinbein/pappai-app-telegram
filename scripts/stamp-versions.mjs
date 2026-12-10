// Sets every help() entry version in the APP manifests to the npm package version.
import { readFileSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

export const manifests = ['authorizer.json', 'bot.json', 'store.json', 'actions.json']

export function stamp(text, version) {
  const manifest = JSON.parse(text)
  for (const feature of Object.values(manifest.main.settings.features)) feature.version = version
  return JSON.stringify(manifest, null, 2) + '\n'
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const root = new URL('../', import.meta.url)
  const check = process.argv[2] === '--check'
  const { version } = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'))
  const stale = []
  for (const name of manifests) {
    const file = new URL(name, root)
    const text = readFileSync(file, 'utf8')
    const next = stamp(text, version)
    // Windows checkouts may use CRLF; compare content only.
    if (next === text.replace(/\r\n/g, '\n')) continue
    if (check) stale.push(name)
    else writeFileSync(file, next)
  }
  if (stale.length) {
    console.error('Run npm run stamp; outdated manifests: ' + stale.join(', '))
    process.exit(1)
  }
}
