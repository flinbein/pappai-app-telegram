import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

for (const filename of ['authorizer.json', 'bot.json', 'store.json', 'actions.json', 'examples/typing/manifest.json']) {
  test(filename + ' has exactly one INSTANCE route per declared method', () => {
    const manifest = JSON.parse(readFileSync(new URL('../' + filename, import.meta.url)))
    assert.deepEqual(Object.keys(manifest), ['main'])
    const { settings } = manifest.main
    const methods = Object.entries(settings.features).filter(([, feature]) => feature.type === 'method')
    const persistent = Object.values(settings.persistent ?? {}).flatMap(worker => worker.methods ?? [])
    const triggers = (settings.triggers ?? []).filter(trigger => trigger.method)
    assert.deepEqual([...persistent, ...triggers.map(trigger => trigger.method)].sort(), methods.map(([name]) => name).sort())
    for (const [name, feature] of methods.filter(([, entry]) => entry.pipe)) {
      assert.equal(triggers.find(trigger => trigger.method === name)?.response, 'stdio')
      assert.equal(feature.command, undefined)
    }
  })
}

test('the agent catalog documents every method and advertises schemas for JSON results and events', () => {
  for (const filename of ['authorizer.json', 'bot.json', 'store.json', 'actions.json']) {
    const { features } = JSON.parse(readFileSync(new URL('../' + filename, import.meta.url))).main.settings
    assert.match(features.telegram.doc, /pappai_help/)
    for (const [name, feature] of Object.entries(features)) {
      assert.ok(feature.description && feature.doc, name)
      if (feature.type === 'method') {
        assert.ok(Object.hasOwn(feature.schema ?? {}, 'input'), name)
        if (!feature.pipe) assert.ok(Object.hasOwn(feature.schema, 'output'), name)
      } else if (feature.type === 'event') {
        assert.ok(Object.hasOwn(feature.schema ?? {}, 'data'), name)
      }
    }
  }
})

test('all help entries report the package version', () => {
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)))
  for (const filename of ['authorizer.json', 'bot.json', 'store.json', 'actions.json']) {
    const { features } = JSON.parse(readFileSync(new URL('../' + filename, import.meta.url))).main.settings
    for (const [name, feature] of Object.entries(features)) assert.equal(feature.version, version, filename + ' ' + name)
  }
})
