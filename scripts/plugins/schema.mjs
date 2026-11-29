export const platforms = ['macos', 'windows', 'linux', 'ios', 'android', 'car', 'harmony']
export const packageLimit = 64 * 1024
export const catalogLimit = 2 * 1024 * 1024
export const assetLimit = 3 * 1024 * 1024

const idSegment = '[a-z](?:[a-z0-9-]{0,46}[a-z0-9])?'
const publisherPattern = new RegExp(`^${idSegment}$`)
const pluginPattern = new RegExp(`^${idSegment}\\.${idSegment}$`)
const versionPattern = /^(?:0|[1-9][0-9]{0,8})\.(?:0|[1-9][0-9]{0,8})\.(?:0|[1-9][0-9]{0,8})$/
const providers = {
  'bilimusic.bili': ['rankedList', 'bilibili'],
  'bilimusic.qq': ['rankedList', 'qq'],
  'bilimusic.netease': ['rankedList', 'netease'],
  'bilimusic.daily': ['recommendation', 'netease'],
  'bilimusic.feed': ['recommendation', 'bilibili']
}

function requireValue(valid, field) {
  if (!valid) throw new Error(`Invalid ${field}`)
}

function validateFields(value, field, required, optional = []) {
  requireValue(value !== null && typeof value === 'object' && !Array.isArray(value), field)
  requireValue(
    required.every(key => Object.hasOwn(value, key)),
    `${field} fields`
  )
  requireValue(
    Object.keys(value).every(key => required.includes(key) || optional.includes(key)),
    `${field} fields`
  )
}

function validateText(value, field, limit) {
  requireValue(typeof value === 'string' && value === value.trim() && value.length > 0 && [...value].length <= limit, field)
  requireValue(!/\p{Cc}/u.test(value), field)
}

function validatePattern(value, pattern, field) {
  requireValue(typeof value === 'string' && value === value.trim() && pattern.test(value), field)
}

function validateList(value, field, limit, validateItem, min = 0) {
  requireValue(Array.isArray(value) && value.length >= min && value.length <= limit, field)
  requireValue(new Set(value).size === value.length, `duplicate ${field}`)
  value.forEach(validateItem)
}

function validateVersion(value, field = 'version') {
  validatePattern(value, versionPattern, field)
}

export function compareVersions(left, right) {
  const leftParts = left.split('.').map(Number)
  const rightParts = right.split('.').map(Number)
  return leftParts[0] - rightParts[0] || leftParts[1] - rightParts[1] || leftParts[2] - rightParts[2]
}

export function validatePluginManifest(value) {
  validateFields(value, 'plugin manifest', ['schemaVersion', 'id', 'version', 'contribution'])
  requireValue(value.schemaVersion === 1, 'plugin manifest schemaVersion')
  validatePattern(value.id, pluginPattern, 'plugin id')
  validateVersion(value.version)

  const declared = value.contribution
  if (declared?.kind === 'theme') {
    validateFields(declared, 'theme contribution', ['kind', 'tokens'])
    validateFields(declared.tokens, 'theme tokens', ['accent'])
    validatePattern(declared.tokens.accent, /^#[0-9a-fA-F]{6}$/, 'theme accent')
    requireValue(!Object.hasOwn(providers, value.id), 'reserved first-party contribution')
  } else {
    validateFields(declared, 'provider contribution', ['kind', 'provider'])
    const expected = providers[value.id]
    requireValue(expected && declared.kind === expected[0] && declared.provider === expected[1], 'reserved built-in provider')
  }
  return value
}

export function contributionCategory(contribution) {
  return contribution.kind === 'rankedList' ? 'hot-search' : contribution.kind
}

export function contributionPermissions(contribution) {
  return contribution.kind === 'recommendation' ? ['recommendation-account'] : []
}

export function validateAuthor(value) {
  validateFields(value, 'author', ['id', 'name', 'description'], ['homepage'])
  validatePattern(value.id, publisherPattern, 'author id')
  validateText(value.name, 'author name', 120)
  validateText(value.description, 'author description', 600)
  if (value.homepage !== undefined) {
    validateText(value.homepage, 'author homepage', 400)
    requireValue(Buffer.byteLength(value.homepage) <= 400, 'author homepage length')
    const homepage = new URL(value.homepage)
    requireValue(homepage.protocol === 'https:' && !homepage.username && !homepage.password, 'author homepage')
  }
}

function validateAssetPath(value, pluginId) {
  validateText(value, 'asset path', 240)
  const prefix = `assets/${pluginId}/`
  requireValue(value.startsWith(prefix), 'asset owner')
  validatePattern(value.slice(prefix.length), /^[a-z0-9][a-z0-9-]{0,63}\.(?:png|jpe?g|webp)$/, 'asset file name')
}

function validateRelease(value, published) {
  const fields = ['version', 'minAppVersion', 'platforms', 'permissions', 'changelog']
  if (published) fields.push('sha256', 'size')
  validateFields(value, 'release', fields)
  validateVersion(value.version)
  validateVersion(value.minAppVersion, 'minAppVersion')
  validateList(
    value.platforms,
    'release platforms',
    platforms.length,
    entry => {
      requireValue(platforms.includes(entry), 'release platform')
    },
    1
  )
  validateList(value.permissions, 'release permissions', 1, entry => {
    requireValue(entry === 'recommendation-account', 'release permission')
  })
  validateList(value.changelog, 'release changelog', 20, entry => validateText(entry, 'changelog entry', 300), 1)
  if (published) {
    validatePattern(value.sha256, /^[0-9a-f]{64}$/, 'release sha256')
    requireValue(Number.isSafeInteger(value.size) && value.size > 0 && value.size <= packageLimit, 'release size')
  }
}

export function validatePluginEntry(value, published = false) {
  validateFields(value, 'plugin entry', ['id', 'name', 'description', 'author', 'category', 'keywords', 'releases'], ['icon', 'screenshots'])
  validatePattern(value.id, pluginPattern, 'plugin id')
  validatePattern(value.author, publisherPattern, 'author id')
  requireValue(value.id.split('.')[0] === value.author, 'plugin publisher namespace')
  validateText(value.name, 'plugin name', 120)
  validateText(value.description, 'plugin description', 1000)
  requireValue(['recommendation', 'hot-search', 'theme'].includes(value.category), 'plugin category')
  validateList(value.keywords, 'plugin keywords', 20, entry => validateText(entry, 'keyword', 80))
  if (value.icon !== undefined) validateAssetPath(value.icon, value.id)
  if (value.screenshots !== undefined) validateList(value.screenshots, 'screenshots', 8, entry => validateAssetPath(entry, value.id))
  validateList(value.releases, 'plugin releases', 100, entry => validateRelease(entry, published), 1)
  const versions = value.releases.map(release => release.version)
  requireValue(
    versions.every((version, index) => index === 0 || compareVersions(versions[index - 1], version) > 0),
    'release version order'
  )
}

export function validateRevocations(value, plugins) {
  const seen = new Set()
  validateList(value, 'revocations', 2000, entry => {
    validateFields(entry, 'revocation', ['id', 'version'])
    validatePattern(entry.id, pluginPattern, 'revoked plugin id')
    validateVersion(entry.version)
    requireValue(
      plugins.some(plugin => plugin.id === entry.id && plugin.releases.some(release => release.version === entry.version)),
      'revoked plugin release'
    )
    const key = `${entry.id}/${entry.version}`
    requireValue(!seen.has(key), 'duplicate revocation')
    seen.add(key)
  })
}

export function validateCatalog(value) {
  validateFields(value, 'catalog', ['schemaVersion', 'revision', 'expiresAt', 'authors', 'plugins'], ['revoked'])
  requireValue(value.schemaVersion === 1, 'catalog schemaVersion')
  requireValue(Number.isSafeInteger(value.revision) && value.revision > 0, 'catalog revision')
  requireValue(Number.isSafeInteger(value.expiresAt) && value.expiresAt > 0, 'catalog expiresAt')
  validateList(value.authors, 'catalog authors', 2000, validateAuthor, 1)
  validateList(value.plugins, 'catalog plugins', 2000, entry => validatePluginEntry(entry, true), 1)

  const authors = new Set(value.authors.map(author => author.id))
  const plugins = new Set(value.plugins.map(plugin => plugin.id))
  requireValue(authors.size === value.authors.length, 'duplicate authors')
  requireValue(plugins.size === value.plugins.length, 'duplicate plugins')
  requireValue(
    value.plugins.every(plugin => authors.has(plugin.author)),
    'plugin author reference'
  )
  return validateRevocations(value.revoked ?? [], value.plugins)
}

export function validatePackageForRelease(manifest, plugin, release) {
  validatePluginManifest(manifest)
  requireValue(manifest.id === plugin.id && manifest.version === release.version, `manifest identity for ${plugin.id} ${release.version}`)
  requireValue(contributionCategory(manifest.contribution) === plugin.category, `category for ${plugin.id} ${release.version}`)
  requireValue(JSON.stringify(contributionPermissions(manifest.contribution)) === JSON.stringify(release.permissions), `permissions for ${plugin.id} ${release.version}`)
}

export function getPackagePath(plugin, release) {
  return `packages/${plugin.id}/${release.version}/${release.sha256}.json`
}

export function getAssetPaths(plugin) {
  return new Set([plugin.icon, ...(plugin.screenshots ?? [])].filter(Boolean))
}
