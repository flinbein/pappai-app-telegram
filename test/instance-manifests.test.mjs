import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

for (const filename of ['authorizer.json', 'bot.json', 'store.json', 'examples/typing/manifest.json']) {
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
