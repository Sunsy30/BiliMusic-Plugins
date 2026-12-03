import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {generateKeyPairSync} from 'node:crypto'
import {cp, mkdir, mkdtemp, readFile, readlink, readdir, rm, symlink, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {test} from 'node:test'
import {buildDesktopV4, createDesktopTrust, verifyDesktopV4Snapshot} from '../plugins/catalog.mjs'
import {buildPluginArchive} from '../plugins/lib/archive.mjs'
import {runPublication} from '../plugins/publish.mjs'
import {getPackagePath} from '../plugins/schema.mjs'

async function fixture(t, withOfficial = false) {
  const root = await mkdtemp(join(tmpdir(), 'plugin-publish-test-'))
  t.after(() => rm(root, {recursive: true, force: true}))
  const keys = async name => {
    const {privateKey, publicKey} = generateKeyPairSync('ed25519')
    const paths = [join(root, name + '.key'), join(root, name + '.pub')]
    await Promise.all([
      writeFile(paths[0], privateKey.export({type: 'pkcs8', format: 'pem'})),
      writeFile(paths[1], publicKey.export({type: 'spki', format: 'pem'}))
    ])
    return paths
  }
  const [[rootPrivate, recoveryPublicKey], [privateKey, signingPublic]] = await Promise.all([keys('recovery'), keys('signing')])
  const source = join(root, 'source')
  const author = {id: 'community', name: 'Community', description: 'Test author'}
  const id = 'community.accent'
  const packages = join(source, 'packages', id)
  await mkdir(packages, {recursive: true})
  await mkdir(join(source, 'authors'))
  await writeFile(join(source, 'authors', 'community.json'), JSON.stringify(author))
  await writeFile(join(source, 'registry.json'), JSON.stringify({schemaVersion: 1, revoked: []}))
  const version = '1.0.0'
  const shared = {version, format: 'bmplugin/1', hostApiVersion: 2, minAppVersion: '0.5.0', platforms: ['macos'], permissions: []}
  const bytes = buildPluginArchive(new Map([['manifest.json', Buffer.from(JSON.stringify({...shared, id, entry: null}))]]))
  await writeFile(join(packages, version + '.bmplugin'), bytes)
  await writeFile(join(packages, 'plugin.json'), JSON.stringify({id, author: author.id, name: 'Accent', description: 'Sample', category: 'theme', keywords: [], releases: [{...shared, changelog: ['Initial release']}]}))
  if (withOfficial) {
    const officialId = 'builtin.accent'
    const folder = join(source, 'packages', officialId)
    await mkdir(folder)
    await writeFile(join(source, 'authors', 'builtin.json'), JSON.stringify({...author, id: 'builtin', organization: 'official'}))
    await writeFile(join(source, 'organizations.json'), JSON.stringify({schemaVersion: 1, organizations: [{id: 'official', name: 'Official', official: true, authors: ['builtin']}]}))
    await writeFile(join(folder, version + '.bmplugin'), buildPluginArchive(new Map([['manifest.json', Buffer.from(JSON.stringify({...shared, id: officialId, entry: null}))]])))
    await writeFile(join(folder, 'plugin.json'), JSON.stringify({id: officialId, author: 'builtin', name: 'Official Accent', description: 'Sample', category: 'theme', keywords: [], releases: [{...shared, changelog: ['Initial release']}]}))
  }
  const now = Math.floor(Date.now() / 1000)
  const trust = join(root, 'trust.json')
  await createDesktopTrust({output: trust, recoveryPrivateKey: rootPrivate, publicKey: signingPublic, epoch: 1, notBefore: now - 60})
  const previous = join(root, 'previous')
  await buildDesktopV4({source, output: previous, privateKey, recoveryPublicKey, trust, revision: 1, expiresAt: now + 3600, firstRelease: true})
  const active = await verifyDesktopV4Snapshot({directory: previous, recoveryPublicKey})
  const websiteRoot = join(root, 'website')
  await mkdir(websiteRoot)
  await cp(previous, join(websiteRoot, 'original'), {recursive: true})
  await symlink('original', join(websiteRoot, 'current'))
  const websiteScript = fileURLToPath(new URL('../plugins/publish-website.py', import.meta.url))
  const actions = []
  const remote = {
    previous, recoveryPublicKey, privateKey, trust,
    clone: async () => actions.push('clone'),
    verifyWebsite: async expected => {
      actions.push('verifyWebsite')
      assert.deepEqual(await verifyDesktopV4Snapshot({directory: await resolveWebsite(), recoveryPublicKey}), expected)
    },
    verifyMirror: async () => actions.push('verifyMirror'),
    probeMirror: async () => actions.push('probeMirror'),
    website: async (action, input) => {
      actions.push(action)
      return JSON.parse(execFileSync('python3', [websiteScript, websiteRoot, action], {input: JSON.stringify(input)}))
    }
  }
  const resolveWebsite = async () => join(websiteRoot, await readlink(join(websiteRoot, 'current')))
  return {root, source, id, active, remote, websiteRoot, actions, recoveryPublicKey, previous, output: join(root, 'next')}
}

test('dry run builds, independently verifies and checks both live endpoints without any write operations', async t => {
  const data = await fixture(t)
  const checked = await runPublication({...data, dryRun: true})
  assert.equal(checked.previous_revision, 1)
  assert.equal(checked.revision, 2)
  assert.equal(checked.dry_run, true)
  assert.equal(checked.status, 'verified')
  assert.match(checked.catalog_sha256, /^[a-f0-9]{64}$/u)
  assert.deepEqual(data.actions, ['clone', 'verifyWebsite', 'verifyMirror', 'check', 'probeMirror', 'verifyWebsite', 'verifyMirror', 'check'])
  assert.deepEqual((await readdir(data.websiteRoot)).sort(), ['current', 'original'])
  assert.equal(await readlink(join(data.websiteRoot, 'current')), 'original')
  const candidate = await verifyDesktopV4Snapshot({directory: data.output, recoveryPublicKey: data.recoveryPublicKey})
  assert.equal(candidate.catalog.revision, data.active.catalog.revision + 1)
  assert.equal(candidate.catalogDigest, checked.catalog_sha256)
  assert.deepEqual(candidate.catalog.plugins, data.active.catalog.plugins)
  assert.deepEqual(await readFile(join(data.previous, 'catalog-v4.json')), await readFile(join(data.websiteRoot, 'original/catalog-v4.json')))
})

test('formal publish rolls both endpoints back on post-activation verification failure', async t => {
  const data = await fixture(t)
  await assert.rejects(runPublication({...data, dryRun: false, revoke: {id: data.id, version: '1.0.0'}, remote: {...data.remote,
    commitCandidate: async () => 'candidate',
    push: async () => data.actions.push('push'),
    rollbackMirror: async () => data.actions.push('rollbackMirror'),
    verifyWebsite: async snapshot => {
      if (snapshot.catalog.revision === 2) throw new Error('Verification failed')
      await data.remote.verifyWebsite(snapshot)
    }
  }}), /Verification failed/)
  assert.equal(await readlink(join(data.websiteRoot, 'current')), 'original')
  assert.ok(data.actions.includes('activate'))
  assert.ok(data.actions.includes('rollbackMirror'))
  assert.deepEqual((await readdir(data.websiteRoot)).sort(), ['.catalog-publisher.lock', 'current', 'original'])
})

test('the scheduled renewal keeps a fresh catalog and emergency revocations survive the next full build', async t => {
  const data = await fixture(t)
  const revoked = {id: data.id, version: '1.0.0'}
  await runPublication({...data, dryRun: true, revoke: revoked})
  const replacement = join(data.root, 'replacement')
  const remote = {...data.remote, previous: data.output, verifyWebsite: async () => {}, website: async () => {}}
  const next = await runPublication({...data, remote, dryRun: true, output: replacement})
  assert.equal(next.revision, 3)
  const snapshot = await verifyDesktopV4Snapshot({directory: replacement, recoveryPublicKey: data.recoveryPublicKey})
  assert.deepEqual(snapshot.catalog.revoked, [revoked])
  const retained = await runPublication({...data, remote, mode: 'renew', dryRun: false, output: join(data.root, 'renewal')})
  assert.equal(retained.status, 'current')
  assert.equal(retained.revision, 2)
})

test('content builds retain signed official history missing from the community source', async t => {
  const data = await fixture(t, true)
  await rm(join(data.source, 'packages', 'builtin.accent'), {recursive: true, force: true})
  await runPublication({...data, dryRun: true})
  const candidate = await verifyDesktopV4Snapshot({directory: data.output, recoveryPublicKey: data.recoveryPublicKey})
  assert.deepEqual(candidate.catalog.plugins, data.active.catalog.plugins)
  const official = candidate.catalog.plugins.find(plugin => plugin.id === 'builtin.accent')
  const packagePath = getPackagePath(official, official.releases[0])
  assert.deepEqual(await readFile(join(data.previous, packagePath)), await readFile(join(data.output, packagePath)))
})
