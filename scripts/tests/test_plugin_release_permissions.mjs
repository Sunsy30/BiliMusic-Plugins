import assert from 'node:assert/strict'
import {readFile, readdir} from 'node:fs/promises'
import {test} from 'node:test'
import {NAME_MAX_BYTES, SCOPE_MAX_BYTES} from '../plugins/lib/permissions.mjs'
import {validatePluginEntry} from '../plugins/schema.mjs'

const platforms = ['macos', 'windows', 'linux', 'ios', 'android', 'car', 'harmony']

function pluginWith(permission, minAppVersion = '0.5.0') {
  return {
    id: 'community.accent',
    author: 'community',
    name: 'Accent',
    description: 'Sample',
    category: 'theme',
    keywords: [],
    releases: [
      {
        format: 'bmplugin/1',
        hostApiVersion: 2,
        version: '1.0.0',
        minAppVersion,
        platforms,
        permissions: [permission],
        changelog: ['Initial release']
      }
    ]
  }
}

test('a registered permission within the list limits passes', () => {
  assert.doesNotThrow(() => validatePluginEntry(pluginWith({name: 'player.read'}), false, 'source'))
  assert.doesNotThrow(() => validatePluginEntry(pluginWith({name: 'player.read', scope: {allow: 'x'.repeat(SCOPE_MAX_BYTES - 12)}}), false, 'source'))
})

test('a permission name longer than the client limit is rejected', () => {
  const name = `${'a'.repeat(NAME_MAX_BYTES - 4)}.read`
  assert.equal(Buffer.byteLength(name), NAME_MAX_BYTES + 1)
  assert.throws(() => validatePluginEntry(pluginWith({name}), false, 'source'), /Invalid release permission name length/)
})

test('an unregistered permission name is rejected', () => {
  assert.throws(() => validatePluginEntry(pluginWith({name: 'made.up'}), false, 'source'), /Invalid registered release permission/)
})

test('a scope that serializes past 8192 bytes is rejected', () => {
  const scope = {allow: 'x'.repeat(SCOPE_MAX_BYTES - 11)}
  assert.equal(Buffer.byteLength(JSON.stringify(scope)), SCOPE_MAX_BYTES + 1)
  assert.throws(() => validatePluginEntry(pluginWith({name: 'player.read', scope}), false, 'source'), /Invalid release permission scope size/)
})

test('a scope that is not a JSON object is rejected', () => {
  for (const scope of [null, [], 'player.read']) {
    assert.throws(() => validatePluginEntry(pluginWith({name: 'player.read', scope}), false, 'source'), /Invalid release permission scope/)
  }
})

test('a required permission introduced after minAppVersion is rejected', () => {
  const permission = {name: 'notifications.send', required: true}
  assert.throws(() => validatePluginEntry(pluginWith(permission, '0.5.0'), false, 'source'), /Invalid release permission introduced version/)
  assert.doesNotThrow(() => validatePluginEntry(pluginWith(permission, '0.5.2'), false, 'source'))
  const implicitRequired = {name: 'notifications.send'}
  assert.throws(() => validatePluginEntry(pluginWith(implicitRequired, '0.5.0'), false, 'source'), /Invalid release permission introduced version/)
  assert.doesNotThrow(() => validatePluginEntry(pluginWith(implicitRequired, '0.5.2'), false, 'source'))
  assert.doesNotThrow(() => validatePluginEntry(pluginWith({name: 'notifications.send', required: false}, '0.5.0'), false, 'source'))
})

test('permissions that shipped in 0.4.8 stay installable from 0.4.8', () => {
  assert.doesNotThrow(() => validatePluginEntry(pluginWith({name: 'player.read', required: true}, '0.4.8'), false, 'source'))
})

test('every published package still passes the release gate', async () => {
  const packages = await readdir('plugins/packages')
  for (const id of packages) {
    const metadata = JSON.parse(await readFile(`plugins/packages/${id}/plugin.json`, 'utf8'))
    assert.doesNotThrow(() => validatePluginEntry(metadata, false, 'source'), id)
  }
})
