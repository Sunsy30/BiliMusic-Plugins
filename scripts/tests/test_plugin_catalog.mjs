import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {generateKeyPairSync} from 'node:crypto'
import {cp, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {fileURLToPath} from 'node:url'
import {buildCatalog, buildDesktopV4, createDesktopTrust, getPublicKeyBytes, verifyDesktopV4Distribution, verifyDistribution} from '../plugins/catalog.mjs'
import {getPackagePath, validatePluginManifest} from '../plugins/schema.mjs'

import {buildPluginArchive} from '../plugins/lib/archive.mjs'

const fixtures = fileURLToPath(new URL('../../plugins/', import.meta.url))

async function workspace(t) {
  const root = await mkdtemp(join(tmpdir(), 'bilimusic-plugin-test-'))
  t.after(() => rm(root, {recursive: true, force: true}))
  const {privateKey, publicKey} = generateKeyPairSync('ed25519')
  assert.equal(getPublicKeyBytes(publicKey).length, 32)
  const privatePath = join(root, 'private.pem')
  const publicPath = join(root, 'public.pem')
  await Promise.all([writeFile(privatePath, privateKey.export({type: 'pkcs8', format: 'pem'})), writeFile(publicPath, publicKey.export({type: 'spki', format: 'pem'}))])
  const source = join(root, 'source')
  await cp(fixtures, source, {recursive: true})
  // These legacy catalog tests cover declaration/1, independent of live Release assets.
  const removedPlugins = new Set()
  for (const name of await readdir(join(source, 'packages'))) {
    const folder = join(source, 'packages', name)
    const plugin = JSON.parse(await readFile(join(folder, 'plugin.json')))
    if (plugin.releases.every(release => release.format === 'bmplugin/1')) {
      await rm(folder, {recursive: true})
      removedPlugins.add(plugin.id)
    }
  }
  const registryPath = join(source, 'registry.json')
  const registry = JSON.parse(await readFile(registryPath))
  await writeFile(registryPath, JSON.stringify({...registry, revoked: registry.revoked.filter(entry => !removedPlugins.has(entry.id))}))
  const output = join(root, 'primary', 'plugin-registry')
  const expiresAt = Math.floor(Date.now() / 1000) + 600
  const options = {source, output, privateKey: privatePath, revision: 1, expiresAt, firstRelease: true}
  return {root, source, options, output, publicPath}
}

test('official and example packages share a deterministic, verifiable catalog across mirrors', async t => {
  const {options, output, root, publicPath} = await workspace(t)
  const primary = await buildCatalog(options)
  const mirror = join(root, 'mirror', 'plugin-registry')
  await buildCatalog({...options, output: mirror})

  assert.deepEqual(await verifyDistribution({directory: output, publicKey: publicPath}), primary)
  if (process.platform !== 'win32') assert.equal((await stat(output)).mode & 0o777, 0o755)
  assert.deepEqual(await verifyDistribution({directory: mirror, publicKey: publicPath}), primary)
  for (const file of ['catalog.json', 'index.json']) {
    assert.deepEqual(await readFile(join(output, file)), await readFile(join(mirror, file)))
  }
  for (const id of ['bilimusic.bili', 'bilimusic.daily', 'bilimusic.feed', 'bilimusic.qq', 'bilimusic.netease', 'bilimusic-examples.lantern']) {
    assert.ok(
      primary.plugins.some(plugin => plugin.id === id),
      id
    )
  }
  assert.deepEqual(primary.plugins.find(plugin => plugin.id === 'bilimusic.daily').releases[0].permissions, ['recommendation-account'])
  assert.equal(primary.plugins.find(plugin => plugin.id === 'bilimusic-examples.lantern').category, 'theme')
  await assert.rejects(buildCatalog(options), /output already exists/)
})

test('an altered or expired catalog and an altered package fail verification', async t => {
  const {options, output, publicPath, root} = await workspace(t)
  const catalog = await buildCatalog(options)
  const verify = extra => verifyDistribution({directory: output, publicKey: publicPath, ...extra})
  await assert.rejects(verify({now: catalog.expiresAt}), /expired/)
  const wrongKey = generateKeyPairSync('ed25519').publicKey.export({type: 'spki', format: 'pem'})
  const wrongKeyPath = join(root, 'wrong.pem')
  await writeFile(wrongKeyPath, wrongKey)
  await assert.rejects(verify({publicKey: wrongKeyPath}), /Invalid catalog signature/)

  const indexPath = join(output, 'index.json')
  const originalIndex = await readFile(indexPath)
  await writeFile(indexPath, '{}')
  await assert.rejects(verify(), /index differs/)
  await writeFile(indexPath, originalIndex)

  const plugin = catalog.plugins[0]
  const packagePath = join(output, getPackagePath(plugin, plugin.releases[0]))
  const altered = await readFile(packagePath)
  altered[0] = 0
  await writeFile(packagePath, altered)
  await assert.rejects(verify(), /Package integrity check failed/)
})

test('updates require increasing revisions, preserve published versions, and keep revocations', async t => {
  const {options, output, root, source} = await workspace(t)
  await buildCatalog(options)
  const nextOutput = join(root, 'candidate', 'plugin-registry')
  const next = {...options, firstRelease: false, previous: output, output: nextOutput}
  await assert.rejects(buildCatalog(next), /revision must increase/)

  const sampleTheme = join(source, 'packages', 'bilimusic-examples.lantern', '1.0.0.json')
  const originalManifest = await readFile(sampleTheme)
  const manifest = JSON.parse(originalManifest)
  manifest.contribution.tokens.accent = manifest.contribution.tokens.accent === '#001122' ? '#004455' : '#001122'
  await writeFile(sampleTheme, JSON.stringify(manifest))
  await assert.rejects(buildCatalog({...next, revision: 2}), /Published release cannot be replaced/)
  await writeFile(sampleTheme, originalManifest)

  const registryPath = join(source, 'registry.json')
  const originalRegistry = JSON.parse(await readFile(registryPath))
  const revocation = {id: 'bilimusic.bili', version: '1.0.0'}
  const revoked = [...(originalRegistry.revoked ?? []).filter(item => item.id !== revocation.id || item.version !== revocation.version), revocation]
  await writeFile(registryPath, JSON.stringify({...originalRegistry, revoked}))
  const biliFolder = join(source, 'packages', 'bilimusic.bili')
  const biliMetadata = JSON.parse(await readFile(join(biliFolder, 'plugin.json')))
  const biliManifest = JSON.parse(await readFile(join(biliFolder, '1.0.0.json')))
  const version = `${Math.max(...biliMetadata.releases.map(release => Number(release.version.split('.')[0]))) + 1}.0.0`
  biliMetadata.releases.unshift({...biliMetadata.releases[0], version, changelog: ['更新插件。']})
  await writeFile(join(biliFolder, 'plugin.json'), JSON.stringify(biliMetadata))
  await writeFile(join(biliFolder, `${version}.json`), JSON.stringify({...biliManifest, version}))
  const updated = await buildCatalog({...next, revision: 2})
  assert.ok(updated.revoked.some(item => item.id === revocation.id && item.version === revocation.version))
  const updatedVersions = updated.plugins.find(plugin => plugin.id === 'bilimusic.bili').releases.map(release => release.version)
  assert.ok(updatedVersions.includes('1.0.0'))
  assert.ok(updatedVersions.includes(version))
  await writeFile(registryPath, JSON.stringify({schemaVersion: 1, revoked: []}))
  await assert.rejects(buildCatalog({...next, previous: nextOutput, output: join(root, 'replaced'), revision: 3}), /Revocation cannot be removed/)
})

test('manifests are declarative and provider permissions are reserved for official plugins', () => {
  const manifest = {schemaVersion: 1, id: 'community.accent', version: '1.0.0', contribution: {kind: 'theme', tokens: {accent: '#ff8800'}}}
  assert.equal(validatePluginManifest(manifest), manifest)
  assert.throws(() => validatePluginManifest({...manifest, script: 'index.js'}), /manifest fields/)
  assert.throws(() => validatePluginManifest({...manifest, id: '../accent'}), /plugin id/)
  assert.throws(() => validatePluginManifest({...manifest, contribution: {kind: 'recommendation', provider: 'netease'}}), /reserved built-in provider/)
  assert.throws(() => validatePluginManifest({...manifest, id: 'bilimusic.bili'}), /reserved first-party contribution/)
  assert.throws(() => validatePluginManifest({...manifest, contribution: {kind: 'theme', tokens: {accent: 'url(https://example.com)'}}}), /theme accent/)
})

test('registry asset validation rejects symlinks, mislabeled files and foreign asset paths', async t => {
  const {options, source} = await workspace(t)
  const id = 'bilimusic-examples.lantern'
  const metadataPath = join(source, 'packages', id, 'plugin.json')
  const metadata = JSON.parse(await readFile(metadataPath))
  const assets = join(source, 'assets', id)
  const asset = join(assets, 'unsafe-fixture.png')
  await mkdir(assets, {recursive: true})

  metadata.icon = 'assets/another.publisher/preview.png'
  await writeFile(metadataPath, JSON.stringify(metadata))
  await assert.rejects(buildCatalog(options), /Invalid asset owner/)

  metadata.icon = `assets/${id}/unsafe-fixture.png`
  await writeFile(metadataPath, JSON.stringify(metadata))
  await symlink(metadataPath, asset)
  await assert.rejects(buildCatalog(options), /Invalid file or file size/)
  await rm(asset)
  await writeFile(asset, '<script></script>')
  await assert.rejects(buildCatalog(options), /Invalid image type/)
})

test('executable submissions keep historical packages and generate a verifiable v4 catalog', async t => {
  const {root, source, output: legacyOutput, options, publicPath} = await workspace(t)
  const {privateKey, publicKey} = generateKeyPairSync('ed25519')
  const recoveryPrivateKey = join(root, 'test-root-private.pem')
  const recoveryPublicKey = join(root, 'test-root-public.pem')
  await writeFile(recoveryPrivateKey, privateKey.export({type: 'pkcs8', format: 'pem'}))
  await writeFile(recoveryPublicKey, publicKey.export({type: 'spki', format: 'pem'}))
  const trust = join(root, 'trust.json')
  await createDesktopTrust({output: trust, publicKey: publicPath, epoch: 1, recoveryPrivateKey, notBefore: Math.floor(Date.now() / 1000) - 60})

  const id = 'bilimusic.daily'
  const folder = join(source, 'packages', id)
  const metadataPath = join(folder, 'plugin.json')
  const historicalPath = join(folder, '1.0.0.json')
  const historical = await readFile(historicalPath)
  const metadata = JSON.parse(await readFile(metadataPath))
  const release = {format: 'bmplugin/1', version: '2.0.0', hostApiVersion: 1, minAppVersion: '0.4.8', platforms: ['macos'], permissions: []}
  const archivePath = join(folder, '2.0.0.bmplugin')
  await writeFile(metadataPath, JSON.stringify({...metadata, releases: [{...release, changelog: ['可执行插件。']}, ...metadata.releases]}))
  await writeFile(archivePath, buildPluginArchive(new Map([
    ['manifest.json', Buffer.from(JSON.stringify({...release, id, entry: 'code/main.js'}))],
    ['code/main.js', Buffer.from('export function activate() {}')]
  ])))

  const output = join(root, 'v4')
  const config = {...options, output, trust, recoveryPublicKey}
  const catalog = await buildDesktopV4(config)
  assert.equal(catalog.schemaVersion, 4)
  assert.equal(catalog.plugins[0].releases[0].format, 'bmplugin/1')
  assert.deepEqual(await verifyDesktopV4Distribution({directory: output, recoveryPublicKey}), catalog)
  await buildCatalog({...options, output: legacyOutput, publishV3: true})
  assert.deepEqual(await readFile(historicalPath), historical)
  await writeFile(archivePath, 'invalid archive')
  await assert.rejects(buildDesktopV4({...config, output: join(root, 'invalid')}), /Plugin package size is out of bounds/)
})

test('the PR check guards trusted metadata and historical packages and allows a community metadata update', async t => {
  const {root, source} = await workspace(t)
  const guard = fileURLToPath(new URL('../plugins/check-submission.mjs', import.meta.url))
  const git = (...args) => execFileSync('git', args, {cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']}).trim()
  git('init', '--initial-branch=main')
  const plugins = join(root, 'plugins')
  await cp(source, plugins, {recursive: true})
  const commit = message => {
    git('add', 'plugins')
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', message)
    return git('rev-parse', 'HEAD')
  }
  const verify = (base, head) => execFileSync(process.execPath, [guard, base, head], {cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']})
  const base = commit('trusted baseline')
  const reportFrom = (base, head) => {
    try {
      return verify(base, head)
    } catch (error) {
      return error.stdout
    }
  }
  const daily = join(plugins, 'packages', 'bilimusic.daily')
  await writeFile(join(daily, '2.0.0.bmplugin'), 'No binary submissions')
  assert.match(reportFrom(base, commit('binary')), /protected configuration are immutable/)
  git('reset', '--hard', base)
  await writeFile(join(daily, '1.0.0.json'), '{}')
  assert.match(reportFrom(base, commit('modified history')), /Historical packages/)
  git('reset', '--hard', base)
  await writeFile(join(plugins, 'organizations.json'), '{}')
  assert.match(reportFrom(base, commit('modified organization')), /protected configuration are immutable/)
  git('reset', '--hard', base)
  const example = join(plugins, 'authors', 'community.json')
  await writeFile(example, JSON.stringify({id: 'community', name: 'Community', description: 'Community maintainer'}))
  assert.match(verify(base, commit('community author')), /classification=new-plugin/)
})
