import {isPackagePath, PluginError} from './contract.mjs'

export const THEME_TOKENS = Object.freeze([
  'background', 'surface', 'surfaceRaised', 'textPrimary', 'textMuted', 'border', 'accent', 'accentForeground',
  'selection', 'focus', 'danger', 'warning', 'success'
])
export const THEME_ASSET_SLOTS = Object.freeze({
  fonts: Object.freeze(['ui', 'lyrics', 'mono']),
  icons: Object.freeze(['play', 'pause', 'previous', 'next', 'queue']),
  backgrounds: Object.freeze(['app', 'player', 'lyrics'])
})
export const THEME_LIMITS = Object.freeze({
  document: 16 * 1024,
  fonts: 512 * 1024,
  icons: 64 * 1024,
  backgrounds: 768 * 1024,
  total: 2 * 1024 * 1024
})

const color = value => typeof value === 'string' && /^#[\da-f]{6}$/i.test(value)
const map = (value, keys, entry) => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  Object.entries(value).every(([key, data]) => keys.includes(key) && entry(data))
const assetPaths = (kind, slots, input) => map(input, slots, value => isPackagePath(value) &&
  /^(?:assets|themes)\//.test(value) && value.endsWith(kind === 'fonts' ? '.woff2' : '.png'))

export function validateThemeDocument(document) {
  const channels = ['light', 'dark']
  const types = Object.keys(THEME_ASSET_SLOTS)
  if (!map(document, [...channels, ...types], () => true) ||
      channels.some(mode => document[mode] !== undefined && !map(document[mode], THEME_TOKENS, color)) ||
      types.some(kind => document[kind] !== undefined && !assetPaths(kind, THEME_ASSET_SLOTS[kind], document[kind]))) {
    throw new PluginError('invalid_argument', 'Invalid plugin theme document')
  }
  return document
}

const pngHeader = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]
const uint32 = (bytes, index) => bytes[index] * 0x1000000 + bytes[index + 1] * 0x10000 + bytes[index + 2] * 0x100 + bytes[index + 3]

export function validThemeAsset(kind, bytes) {
  if (!(bytes instanceof Uint8Array) || !Object.hasOwn(THEME_ASSET_SLOTS, kind) || bytes.length > THEME_LIMITS[kind]) return false
  if (kind === 'fonts') {
    return bytes.length >= 48 && uint32(bytes, 0) === 0x774f4632 && uint32(bytes, 8) === bytes.length &&
      uint32(bytes, 16) > 0 && uint32(bytes, 16) <= 3 * 1024 * 1024
  }
  const dimension = kind === 'icons' ? 128 : 2048
  return bytes.length >= 45 && pngHeader.every((byte, index) => bytes[index] === byte) &&
    [uint32(bytes, 16), uint32(bytes, 20)].every(size => size > 0 && size <= dimension)
}
