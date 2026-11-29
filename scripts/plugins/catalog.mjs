import {createPrivateKey, createPublicKey, createHash, generateKeyPairSync, sign, verify} from 'node:crypto'
import {chmod, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile} from 'node:fs/promises'
import {dirname, join, resolve} from 'node:path'
import {fileURLToPath, pathToFileURL} from 'node:url'
import {isDeepStrictEqual, parseArgs} from 'node:util'
import {assetLimit, catalogLimit, getAssetPaths, getPackagePath, packageLimit, validateAuthor, validateCatalog, validatePackageForRelease, validatePluginEntry} from './schema.mjs'

const registryRoot = fileURLToPath(new URL('../../plugins/', import.meta.url))
const maxPayload = Math.floor((catalogLimit * 3) / 4) - 128
const publicKeyPrefix = Buffer.from('302a300506032b6570032100', 'hex')
const secondsNow = () => Math.floor(Date.now() / 1000)

function jsonBytes(value) {
  return Buffer.from(`${JSON.stringify(value, null, 2)}\n`)
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

async function readFileBounded(path, maxBytes) {
  const metadata = await lstat(path)
  if (!metadata.isFile() || metadata.size > maxBytes) throw new Error(`Invalid file or file size: ${path}`)
  const bytes = await readFile(path)
  if (bytes.length > maxBytes) throw new Error(`File exceeds size limit: ${path}`)
  return bytes
}

async function readJson(path, maxBytes) {
  try {
    return JSON.parse(await readFileBounded(path, maxBytes))
  } catch (error) {
    throw new Error(`Unable to read JSON: ${path}`, {cause: error})
  }
}

function getRegistryFolder(source, path) {
  return lstat(join(source, path)).then(file => {
    if (!file.isDirectory()) throw new Error(`Expected registry directory: ${path}`)
    return join(source, path)
  })
}

function validateImage(path, bytes) {
  const png = bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
  const jpeg = bytes.subarray(0, 3).toString('hex') === 'ffd8ff'
  const webp = bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP'
  if (!((path.endsWith('.png') && png) || (/\.jpe?g$/u.test(path) && jpeg) || (path.endsWith('.webp') && webp))) {
    throw new Error(`Invalid image type: ${path}`)
  }
}

async function readRegistry(source, revision, expiresAt) {
  const registry = await readJson(join(source, 'registry.json'), packageLimit)
  if (registry?.schemaVersion !== 1 || Object.keys(registry).some(field => field !== 'schemaVersion' && field !== 'revoked')) {
    throw new Error('Invalid source registry')
  }
  const authorsPath = await getRegistryFolder(source, 'authors')
  const authors = await Promise.all(
    (await readdir(authorsPath)).sort().map(async name => {
      const author = await readJson(join(authorsPath, name), packageLimit)
      validateAuthor(author)
      if (name !== `${author.id}.json`) throw new Error(`Author ID must match its filename: ${name}`)
      return author
    })
  )

  const content = new Map()
  const pluginsPath = await getRegistryFolder(source, 'packages')
  const plugins = await Promise.all(
    (await readdir(pluginsPath)).sort().map(async name => {
      const pluginPath = await getRegistryFolder(pluginsPath, name)
      const metadata = await readJson(join(pluginPath, 'plugin.json'), packageLimit)
      validatePluginEntry(metadata)
      if (metadata.id !== name) throw new Error(`Plugin ID must match its directory: ${name}`)
      const releases = await Promise.all(
        metadata.releases.map(async release => {
          const manifest = await readJson(join(pluginPath, `${release.version}.json`), packageLimit)
          validatePackageForRelease(manifest, metadata, release)
          const bytes = jsonBytes(manifest)
          const published = {...release, sha256: sha256(bytes), size: bytes.length}
          content.set(getPackagePath(metadata, published), bytes)
          return published
        })
      )
      const assets = getAssetPaths(metadata)
      if (assets.size > 0) {
        const assetsPath = await getRegistryFolder(await getRegistryFolder(source, 'assets'), metadata.id)
        await Promise.all(
          [...assets].map(async path => {
            const bytes = await readFileBounded(join(assetsPath, path.split('/').at(-1)), assetLimit)
            validateImage(path, bytes)
            content.set(path, bytes)
          })
        )
      }
      return {...metadata, releases}
    })
  )

  const catalog = {schemaVersion: 1, revision, expiresAt, authors, plugins, revoked: registry.revoked ?? []}
  validateCatalog(catalog)
  return {catalog, content}
}

async function loadKey(path, kind) {
  const buffer = await readFile(path)
  const key = kind === 'private' ? createPrivateKey(buffer) : createPublicKey(buffer)
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('Expected an Ed25519 key')
  return key
}

export function getPublicKeyBytes(key) {
  const der = key.export({format: 'der', type: 'spki'})
  if (der.length !== publicKeyPrefix.length + 32 || !der.subarray(0, publicKeyPrefix.length).equals(publicKeyPrefix)) {
    throw new Error('Expected an Ed25519 public key')
  }
  return der.subarray(publicKeyPrefix.length)
}

function decodeBase64(text, maxBytes) {
  if (typeof text !== 'string' || text.length > Math.ceil(maxBytes / 3) * 4) throw new Error('Invalid base64 field')
  const bytes = Buffer.from(text, 'base64')
  if (bytes.length === 0 || bytes.length > maxBytes || bytes.toString('base64') !== text) throw new Error('Invalid base64 field')
  return bytes
}

async function verifyCatalog(reader, key, now, allowExpired = false) {
  const envelope = JSON.parse(await reader('catalog.json', catalogLimit))
  if (Object.keys(envelope).length !== 2) throw new Error('Invalid signed catalog envelope')
  const payload = decodeBase64(envelope.payload, maxPayload)
  const signature = decodeBase64(envelope.signature, 64)
  if (signature.length !== 64 || !verify(null, payload, key, signature)) throw new Error('Invalid catalog signature')

  const index = await reader('index.json', maxPayload)
  if (!index.equals(payload)) throw new Error('Website index differs from signed catalog')
  const catalog = JSON.parse(payload)
  validateCatalog(catalog)
  if (!allowExpired && catalog.expiresAt <= now) throw new Error('The plugin catalog has expired')

  for (const plugin of catalog.plugins) {
    for (const release of plugin.releases) {
      const location = getPackagePath(plugin, release)
      const bytes = await reader(location, packageLimit)
      if (bytes.length !== release.size || sha256(bytes) !== release.sha256) throw new Error(`Package integrity check failed: ${location}`)
      validatePackageForRelease(JSON.parse(bytes), plugin, release)
    }
    for (const path of getAssetPaths(plugin)) validateImage(path, await reader(path, assetLimit))
  }
  return catalog
}

function checkPreviousCatalog(previous, catalog) {
  if (catalog.revision <= previous.revision) throw new Error('Catalog revision must increase')
  const plugins = new Map(catalog.plugins.map(plugin => [plugin.id, plugin]))
  for (const plugin of previous.plugins) {
    const next = plugins.get(plugin.id)
    if (!next) throw new Error(`Published plugin cannot be removed: ${plugin.id}`)
    for (const release of plugin.releases) {
      const candidate = next.releases.find(item => item.version === release.version)
      if (!isDeepStrictEqual(candidate, release)) {
        throw new Error(`Published release cannot be replaced: ${plugin.id} ${release.version}`)
      }
    }
  }
  const revocations = new Set((catalog.revoked ?? []).map(item => `${item.id}/${item.version}`))
  for (const {id, version} of previous.revoked ?? []) {
    if (!revocations.has(`${id}/${version}`)) throw new Error(`Revocation cannot be removed: ${id} ${version}`)
  }
}

function directoryReader(directory) {
  return (path, limit) => readFileBounded(join(directory, path), limit)
}

function remoteReader(directory) {
  const base = new URL(directory.endsWith('/') ? directory : `${directory}/`)
  if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash) {
    throw new Error('Registry URL must be an HTTPS directory')
  }
  return async (path, limit) => {
    const url = new URL(path, base)
    const response = await fetch(url, {signal: AbortSignal.timeout(10000), redirect: 'error'})
    const size = response.headers.get('content-length')
    if (!response.ok || !response.body || (size && Number(size) > limit)) throw new Error(`Unable to read ${url}`)
    const chunks = []
    let received = 0
    for await (const chunk of response.body) {
      received += chunk.length
      if (received > limit) throw new Error(`Response exceeds size limit: ${url}`)
      chunks.push(chunk)
    }
    return Buffer.concat(chunks, received)
  }
}

async function writeCatalog(target, content, key) {
  await mkdir(dirname(target), {recursive: true})
  const temporary = await mkdtemp(join(dirname(target), '.plugin-registry-'))
  try {
    for (const [path, bytes] of content) {
      const destination = join(temporary, path)
      await mkdir(dirname(destination), {recursive: true})
      await writeFile(destination, bytes)
    }
    const verified = await verifyCatalog(directoryReader(temporary), key, secondsNow())
    await chmod(temporary, 0o755)
    await rename(temporary, target)
    return verified
  } finally {
    await rm(temporary, {recursive: true, force: true})
  }
}

export async function buildCatalog({source = registryRoot, output, privateKey, revision, expiresAt, previous, firstRelease = false}) {
  if (!output || !privateKey || !Number.isSafeInteger(revision) || !Number.isSafeInteger(expiresAt) || expiresAt <= secondsNow()) {
    throw new Error('Build requires --output, --private-key, --revision and a future --expires timestamp')
  }
  if (firstRelease === Boolean(previous) || (firstRelease && revision !== 1)) {
    throw new Error('Use --first-release at revision 1, or provide --previous with the active registry')
  }
  const target = resolve(output)
  try {
    await lstat(target)
    throw new Error(`Registry output already exists: ${target}`)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }

  const {catalog, content} = await readRegistry(source, revision, expiresAt)
  const payload = jsonBytes(catalog)
  if (payload.length > maxPayload) throw new Error('The plugin catalog exceeds its size limit')
  const key = await loadKey(privateKey, 'private')
  const publicKey = createPublicKey(key)
  if (previous) {
    const priorCatalog = await verifyCatalog(directoryReader(previous), publicKey, secondsNow(), true)
    checkPreviousCatalog(priorCatalog, catalog)
  }
  const envelope = jsonBytes({payload: payload.toString('base64'), signature: sign(null, payload, key).toString('base64')})
  if (envelope.length > catalogLimit) throw new Error('The signed catalog exceeds its size limit')
  content.set('index.json', payload)
  content.set('catalog.json', envelope)
  return writeCatalog(target, content, publicKey)
}

export async function verifyDistribution({directory, url, publicKey, now = secondsNow()}) {
  if (Boolean(directory) === Boolean(url) || !publicKey) throw new Error('Verify requires --public-key and exactly one of --directory or --url')
  const reader = directory ? directoryReader(directory) : remoteReader(url)
  return verifyCatalog(reader, await loadKey(publicKey, 'public'), now)
}

async function createKeyPair(directory) {
  if (!directory) throw new Error('Key generation requires --output for a new key directory')
  const {privateKey, publicKey} = generateKeyPairSync('ed25519')
  await mkdir(directory, {mode: 0o700})
  const publicPath = join(directory, 'public.pem')
  await writeFile(join(directory, 'private.pem'), privateKey.export({format: 'pem', type: 'pkcs8'}), {flag: 'wx', mode: 0o600})
  await writeFile(publicPath, publicKey.export({format: 'pem', type: 'spki'}), {flag: 'wx'})
  return publicPath
}

async function main([command, ...args]) {
  const {values} = parseArgs({
    args,
    options: {
      source: {type: 'string'},
      output: {type: 'string'},
      directory: {type: 'string'},
      url: {type: 'string'},
      revision: {type: 'string'},
      expires: {type: 'string'},
      previous: {type: 'string'},
      'first-release': {type: 'boolean'},
      'private-key': {type: 'string'},
      'public-key': {type: 'string'}
    }
  })
  if (command === 'keygen') {
    const publicPath = await createKeyPair(values.output)
    console.log(`Public key: ${publicPath}`)
    return
  }
  if (command === 'public-key') {
    if (!values['public-key']) throw new Error('Public-key requires --public-key')
    console.log(getPublicKeyBytes(await loadKey(values['public-key'], 'public')).toString('base64'))
    return
  }

  let catalog
  switch (command) {
    case 'validate':
      ;({catalog} = await readRegistry(values.source ?? registryRoot, 1, secondsNow() + 1))
      break
    case 'build':
      catalog = await buildCatalog({
        source: values.source,
        output: values.output,
        privateKey: values['private-key'],
        revision: Number(values.revision),
        expiresAt: Math.floor(Date.parse(values.expires) / 1000),
        previous: values.previous,
        firstRelease: values['first-release']
      })
      break
    case 'verify':
      catalog = await verifyDistribution({directory: values.directory, url: values.url, publicKey: values['public-key']})
      break
    default:
      throw new Error('Use validate, build, verify, keygen, or public-key')
  }
  console.log(`${command}: ${catalog.plugins.length} plugins, revision ${catalog.revision}`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error.message)
    if (error.cause) console.error(error.cause.message)
    process.exitCode = 1
  })
}
