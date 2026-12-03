import {inflateRawSync} from 'node:zlib'
import * as contract from './contract.mjs'
import * as theme from './theme.mjs'

const {isPackagePath, manifestResources, validateManifest} = contract
const {ICON_THEME_LIMIT, validateIconThemeDocument, THEME_ASSET_SLOTS, THEME_LIMITS, validateThemeDocument, validThemeAsset} = theme

export const LIMITS = Object.freeze({archive: 16 * 1024 * 1024, expanded: 64 * 1024 * 1024, files: 2048, manifest: 64 * 1024})
const localSignature = 0x04034b50
const centralSignature = 0x02014b50
const endSignature = 0x06054b50
const utf8 = 0x0800
const regularFile = 0x81a4
const minimumDate = 0x0021
const textDecoder = new TextDecoder('utf-8', {fatal: true})

const crcTable = Uint32Array.from({length: 256}, (_, index) => {
  let value = index
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0)
  return value >>> 0
})

function crc32(buffer) {
  let crc = 0xffffffff
  for (const byte of buffer) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 0xff]
  return (crc ^ 0xffffffff) >>> 0
}

function check(condition, message) {
  if (!condition) throw new Error(message)
}

function pathAllowed(name) {
  return isPackagePath(name) && (name === 'manifest.json' || (
    /^(?:code|views|assets|themes|icons)\//.test(name) && !/\.(?:bmplugin|zip)$/i.test(name)
  ))
}

function verifyFiles(files) {
  check(files.size > 0 && files.size <= LIMITS.files, 'Plugin package file count is out of bounds')
  const folded = new Set()
  let total = 0
  for (const [name, contents] of files) {
    check(pathAllowed(name), `Invalid plugin package path: ${name}`)
    const key = name.toLowerCase()
    check(!folded.has(key), 'Duplicate case-insensitive plugin package path')
    folded.add(key)
    total += contents.length
    check(total <= LIMITS.expanded, 'Plugin package expanded data exceeds its limit')
  }
  for (const key of folded) {
    const parts = key.split('/')
    check(!parts.slice(0, -1).some((_, i) => folded.has(parts.slice(0, i + 1).join('/'))), 'Plugin path overlaps a file')
  }
  const bytes = files.get('manifest.json')
  check(bytes?.length > 0 && bytes.length <= LIMITS.manifest, 'Plugin manifest is missing or exceeds its limit')
  const manifest = validateManifest(JSON.parse(textDecoder.decode(bytes)))
  for (const name of manifestResources(manifest)) check(files.has(name), `Missing plugin package resource: ${name}`)
  for (const theme of manifest.contributes?.themes ?? []) {
    const source = files.get(theme.entry)
    check(source.length <= THEME_LIMITS.document, `Theme document exceeds its size limit: ${theme.entry}`)
    const document = validateThemeDocument(JSON.parse(textDecoder.decode(source)))
    const paths = new Set()
    let total = 0
    for (const kind of Object.keys(THEME_ASSET_SLOTS)) {
      for (const path of Object.values(document[kind] ?? {})) {
        const asset = files.get(path)
        check(validThemeAsset(kind, asset), `Missing or invalid theme resource: ${path}`)
        if (!paths.has(path)) total += asset.length
        paths.add(path)
      }
    }
    check(total <= THEME_LIMITS.total, `Theme resources exceed their size limit: ${theme.entry}`)
  }
  for (const iconTheme of manifest.contributes?.iconThemes ?? []) {
    const source = files.get(iconTheme.entry)
    check(source.length <= ICON_THEME_LIMIT, `Icon theme document exceeds its size limit: ${iconTheme.entry}`)
    validateIconThemeDocument(JSON.parse(new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(source)), source.length)
  }
  return manifest
}

function encodeFile(name, source, offset) {
  const filename = Buffer.from(name, 'utf8')
  // ZIP storage mode keeps archive bytes independent of the platform's compression library.
  const compression = 0
  const crc = crc32(source)
  const local = Buffer.alloc(30)
  local.writeUInt32LE(localSignature, 0)
  local.writeUInt16LE(20, 4)
  local.writeUInt16LE(utf8, 6)
  local.writeUInt16LE(compression, 8)
  local.writeUInt16LE(minimumDate, 12)
  local.writeUInt32LE(crc, 14)
  local.writeUInt32LE(source.length, 18)
  local.writeUInt32LE(source.length, 22)
  local.writeUInt16LE(filename.length, 26)

  const central = Buffer.alloc(46)
  central.writeUInt32LE(centralSignature, 0)
  central.writeUInt16LE(0x0314, 4)
  central.writeUInt16LE(20, 6)
  central.writeUInt16LE(utf8, 8)
  central.writeUInt16LE(compression, 10)
  central.writeUInt16LE(minimumDate, 14)
  central.writeUInt32LE(crc, 16)
  central.writeUInt32LE(source.length, 20)
  central.writeUInt32LE(source.length, 24)
  central.writeUInt16LE(filename.length, 28)
  central.writeUInt32LE((regularFile << 16) >>> 0, 38)
  central.writeUInt32LE(offset, 42)
  return {local: [local, filename, source], central: [central, filename], bytes: local.length + filename.length + source.length}
}

export function buildPluginArchive(files) {
  const entries = new Map()
  for (const [name, contents] of files) {
    check(!entries.has(name), 'Duplicate plugin package path')
    entries.set(name, Buffer.from(contents))
  }
  verifyFiles(entries)
  const fileData = []
  const central = []
  let offset = 0
  for (const name of [...entries.keys()].sort()) {
    const encoded = encodeFile(name, entries.get(name), offset)
    offset += encoded.bytes
    check(offset <= LIMITS.archive, 'Plugin package exceeds its compressed size limit')
    fileData.push(...encoded.local)
    central.push(...encoded.central)
  }
  const centralBytes = central.reduce((sum, buffer) => sum + buffer.length, 0)
  check(offset + centralBytes + 22 <= LIMITS.archive, 'Plugin package exceeds its compressed size limit')
  const end = Buffer.alloc(22)
  end.writeUInt32LE(endSignature, 0)
  end.writeUInt16LE(entries.size, 8)
  end.writeUInt16LE(entries.size, 10)
  end.writeUInt32LE(centralBytes, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...fileData, ...central, end])
}

function readCentralEntry(bytes, offset, endAt) {
  check(offset + 46 <= endAt && bytes.readUInt32LE(offset) === centralSignature, 'Invalid ZIP central directory entry')
  const flags = bytes.readUInt16LE(offset + 8)
  const compression = bytes.readUInt16LE(offset + 10)
  check((flags === utf8 || flags === 0) && (compression === 0 || compression === 8), 'Unsupported ZIP flags or compression')
  const nameLength = bytes.readUInt16LE(offset + 28)
  const extra = bytes.readUInt16LE(offset + 30)
  const comment = bytes.readUInt16LE(offset + 32)
  check(nameLength > 0 && extra === 0 && comment === 0 && bytes.readUInt16LE(offset + 34) === 0, 'Unsupported ZIP central metadata')
  const next = offset + 46 + nameLength
  check(next <= endAt, 'Truncated ZIP filename')
  const attributes = bytes.readUInt32LE(offset + 38)
  const fileType = attributes >>> 28
  check((fileType === 0 || fileType === 8) && !(attributes & 0x10), 'Plugin package may only contain regular files')
  const filename = bytes.subarray(offset + 46, next)
  const name = textDecoder.decode(filename)
  check(pathAllowed(name), `Invalid plugin package path: ${name}`)
  return {
    next, name, filename, flags, compression, crc: bytes.readUInt32LE(offset + 16),
    compressed: bytes.readUInt32LE(offset + 20), expanded: bytes.readUInt32LE(offset + 24),
    offset: bytes.readUInt32LE(offset + 42)
  }
}

function readEntryData(bytes, entry, centralAt) {
  const {offset, flags, compression, crc, compressed, expanded, filename} = entry
  check(offset + 30 + filename.length <= centralAt && bytes.readUInt32LE(offset) === localSignature, 'Invalid ZIP local entry')
  check(bytes.readUInt16LE(offset + 6) === flags && bytes.readUInt16LE(offset + 8) === compression &&
    bytes.readUInt32LE(offset + 14) === crc && bytes.readUInt32LE(offset + 18) === compressed &&
    bytes.readUInt32LE(offset + 22) === expanded && bytes.readUInt16LE(offset + 26) === filename.length &&
    bytes.readUInt16LE(offset + 28) === 0, 'ZIP local and central metadata differ')
  const start = offset + 30 + filename.length
  const end = start + compressed
  check(bytes.subarray(offset + 30, start).equals(filename) && end <= centralAt, 'ZIP entry data overlaps or uses an inconsistent path')
  const stored = bytes.subarray(start, end)
  const data = compression ? inflateRawSync(stored, {maxOutputLength: Math.max(1, expanded)}) : stored
  check(data.length === expanded && crc32(data) === crc, 'Invalid ZIP checksum or entry size')
  return {data: Buffer.from(data), end}
}

export function readPluginArchive(input) {
  const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input)
  check(bytes.length >= 22 && bytes.length <= LIMITS.archive, 'Plugin package size is out of bounds')
  const endAt = bytes.length - 22
  check(bytes.readUInt32LE(endAt) === endSignature && bytes.readUInt32LE(endAt + 4) === 0 && bytes.readUInt16LE(endAt + 20) === 0, 'Unsupported ZIP end metadata')
  const count = bytes.readUInt16LE(endAt + 10)
  check(count > 0 && count <= LIMITS.files && bytes.readUInt16LE(endAt + 8) === count, 'Invalid ZIP entry count')
  const centralAt = bytes.readUInt32LE(endAt + 16)
  check(centralAt + bytes.readUInt32LE(endAt + 12) === endAt, 'Invalid ZIP central directory')
  const entries = []
  let expanded = 0
  let cursor = centralAt
  for (let i = 0; i < count; i++) {
    const entry = readCentralEntry(bytes, cursor, endAt)
    expanded += entry.expanded
    check(expanded <= LIMITS.expanded && (entry.name !== 'manifest.json' || entry.expanded <= LIMITS.manifest), 'Plugin package expanded data exceeds its limit')
    entries.push(entry)
    cursor = entry.next
  }
  check(cursor === endAt, 'Unlisted ZIP central directory data')

  const files = new Map()
  let nextOffset = 0
  for (const entry of entries.sort((a, b) => a.offset - b.offset)) {
    check(entry.offset === nextOffset && !files.has(entry.name), 'Duplicate, overlapping or unlisted ZIP content')
    const {data, end} = readEntryData(bytes, entry, centralAt)
    files.set(entry.name, data)
    nextOffset = end
  }
  check(nextOffset === centralAt, 'Unlisted ZIP local directory data')
  return {manifest: verifyFiles(files), files}
}
