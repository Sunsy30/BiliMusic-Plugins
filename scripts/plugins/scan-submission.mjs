import {lstat, readFile, readdir, writeFile} from 'node:fs/promises'
import {join, resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {isDeepStrictEqual, parseArgs} from 'node:util'
import {parse as parseHtml} from 'parse5'
import {PERMISSIONS} from './lib/contract.mjs'
import {scanJs, walk} from './lib/submission-js.mjs'
import {validateIconThemeDocument, validateThemeDocument} from './lib/theme.mjs'
import {sandboxSmoke} from './sandbox-smoke.mjs'
import {downloadReleaseAsset} from './lib/release-asset.mjs'
import {readSourceAuthors, verifyExecutableManifest} from './catalog.mjs'
import {assetLimit, compareVersions, executablePackageLimit, getAssetPaths, packageLimit, validatePluginEntry, sourcePluginPublisher} from './schema.mjs'

const protectedFiles = ['organizations.json', 'registry.json']
// Allowlist local read scopes. Unknown/new permissions need manual review.
const localRead = new Set(['player.read', 'library.read', 'metadata.read', 'lyrics.read', 'chapters.read', 'statistics.read'])
const sensitive = permission => !localRead.has(permission)
const token = /\b(?:gh[pousr]|npm|github_pat)_[a-z0-9_]{20,}\b/iu
const keyMaterial = /\b(?:AKIA[A-Z0-9]{16}|BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY)\b/iu
const includesScope = (older, newer) => Array.isArray(newer) && newer.every(value => older.includes(value))
const coversPath = (older, newer) => (older.endsWith('/') ? newer.startsWith(older) : newer === older || newer.startsWith(older + '/'))

async function readBounded(path, max = packageLimit, optional = false) {
  const stat = await lstat(path).catch(error => {
    if (optional && error.code === 'ENOENT') return undefined
    throw error
  })
  if (!stat) return undefined
  if (!stat.isFile() || stat.size > max) throw new Error('Expected a regular file within the size limit')
  return readFile(path)
}

async function loadRegistry(source) {
  const authors = new Map((await readSourceAuthors(source)).map(author => [author.id, author]))
  const directory = join(source, 'packages')
  if (!(await lstat(directory)).isDirectory()) throw new Error('Invalid packages directory')
  const plugins = new Map()
  for (const name of (await readdir(directory)).sort()) {
    const folder = join(directory, name)
    if (!(await lstat(folder)).isDirectory()) throw new Error('Invalid plugin folder')
    const plugin = JSON.parse(await readBounded(join(folder, 'plugin.json')))
    validatePluginEntry(plugin, false, 'source')
    if (plugin.id !== name || !authors.has(plugin.author)) throw new Error('Invalid plugin identity or author reference')
    sourcePluginPublisher(plugin, authors)
    plugins.set(plugin.id, plugin)
  }
  return {authors, plugins}
}

function scopeCovers(previous = {}, next = {}) {
  return Object.entries(previous).every(([key, older]) => {
    const newer = next[key]
    if (key === 'allow') {
      return Array.isArray(newer) && newer.every(row => row.methods.every(method => older.some(old => row.origin === old.origin && coversPath(old.pathPrefix, row.pathPrefix) && old.methods.includes(method))))
    }
    if (Array.isArray(older)) return includesScope(older, newer)
    if (typeof older === 'number') return typeof newer === 'number' && newer <= older
    return isDeepStrictEqual(older, newer)
  })
}

const coversPlatforms = (before, after) => after.every(platform => before.includes(platform))

export function permissionDiff(before, after) {
  const asMap = release =>
    new Map(
      release?.permissions.map(entry => {
        const permission = typeof entry === 'string' ? {name: entry} : entry
        return [permission.name, {...permission, required: permission.required ?? true, platforms: permission.platforms ?? release.platforms}]
      })
    )
  const oldPermissions = asMap(before)
  const newPermissions = asMap(after)
  const rows = []
  for (const name of new Set([...oldPermissions.keys(), ...newPermissions.keys()])) {
    const old = oldPermissions.get(name)
    const next = newPermissions.get(name)
    if (isDeepStrictEqual(old, next)) continue
    const expanded = next && (!old || (!old.required && next.required) || !coversPlatforms(old.platforms, next.platforms) || !scopeCovers(old.scope, next.scope))
    rows.push({name, before: old, after: next, change: expanded ? 'expanded' : next ? 'changed / narrowed' : 'removed'})
  }
  if (!before || !after) return rows
  const oldPlatforms = [...before.platforms].sort()
  const newPlatforms = [...after.platforms].sort()
  if (!isDeepStrictEqual(oldPlatforms, newPlatforms)) {
    rows.push({name: 'Platforms', before: oldPlatforms, after: newPlatforms, change: coversPlatforms(oldPlatforms, newPlatforms) ? 'narrowed' : 'expanded'})
  }
  const required = release => new Map((release.dependencies ?? []).filter(dep => !dep.optional).map(dep => [dep.id, {...dep, platforms: dep.platforms ?? release.platforms}]))
  const oldDependencies = required(before)
  const newDependencies = required(after)
  for (const id of new Set([...oldDependencies.keys(), ...newDependencies.keys()])) {
    const old = oldDependencies.get(id)
    const next = newDependencies.get(id)
    if (isDeepStrictEqual(old, next)) continue
    const expanded = next && (!old || old.range !== next.range || !coversPlatforms(old.platforms, next.platforms))
    rows.push({name: `Dependency: ${id}`, before: old, after: next, change: expanded ? 'expanded' : next ? 'narrowed' : 'removed'})
  }
  return rows
}

function scanHtml(source, add) {
  for (const node of walk(parseHtml(source), node => [...(node.childNodes ?? []), ...(node.content ? [node.content] : [])])) {
    const attributes = node.attrs ?? []
    if (node.tagName === 'script' && (!attributes.some(attr => attr.name === 'src' && attr.value.trim()) || node.childNodes?.some(child => child.value?.trim()))) {
      add('Inline script')
    }
    if (attributes.some(attr => /^on[a-z]/iu.test(attr.name))) add('Inline event handler')
    if (attributes.some(attr => attr.name === 'srcdoc' || /^javascript:/iu.test([...attr.value].filter(character => character.codePointAt(0) > 32).join('')))) add('Inline executable URL or frame')
  }
}

export function scanArchive({manifest, files}, {publicSource = false} = {}) {
  const failures = new Set()
  const warnings = []
  const methods = new Set()
  const declared = new Set(manifest.permissions.map(permission => permission.name))
  let fileNumber = 0
  for (const [path, bytes] of files) {
    fileNumber++
    const label = `Archive file #${fileNumber}`
    if (!/\.(?:[cm]?js|html?|css)$/iu.test(path)) continue
    let source
    try {
      source = new TextDecoder('utf-8', {fatal: true}).decode(bytes)
    } catch {
      failures.add(`${label}: Invalid UTF-8`)
      continue
    }
    const add = message => failures.add(`${label}: ${message}`)
    if (token.test(source) || keyMaterial.test(source)) add('Potential hardcoded credential')
    if (/\.(?:[cm]?js)$/iu.test(path)) {
      scanJs(source, declared, add, message => warnings.push(`${label}: ${message}`), methods, publicSource)
    } else if (/\.html?$/iu.test(path)) {
      scanHtml(source, add)
    } else if (/url\(\s*(?:['"]\s*)?javascript:/iu.test(source)) {
      add('Inline executable CSS URL')
    }
  }
  return {failures: [...failures], warnings: [...new Set(warnings)], methods: [...methods].sort()}
}

const sameBytes = (one, two) => one?.equals(two ?? Buffer.alloc(0)) ?? !two
export function submissionResult({classification = 'routine-update', failures = [], warnings = [], checks = [], highRisk = [], mergeBlocks = []} = {}) {
  const reasons = [...new Set([
    ...(failures.length ? ['提交包含阻断项'] : []),
    ...(warnings.length ? ['提交包含安全复核告警'] : []),
    ...highRisk, ...mergeBlocks
  ])]
  const risk_level = failures.length || warnings.length || [...highRisk].length ? 'L2' : reasons.length ? 'L1' : 'L0'
  return {classification, failures, warnings, checks, risk_level, auto_merge_eligible: risk_level === 'L0', reasons}
}

const names = release => release.permissions.map(permission => typeof permission === 'string' ? permission : permission.name)
const owns = (record, login) => record?.maintainers?.some(person => person.github?.toLowerCase() === login)
const loginPattern = /^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?$/iu

async function publicRepository(repository) {
  const match = /^https:\/\/github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?:\/tree\/[^?#\s]+)?\/?$/u.exec(repository ?? '')
  if (!match || ['.', '..'].includes(match[2])) return false
  try {
    const token = process.env.REPOSITORY_READ_TOKEN
    const headers = token ? {Authorization: `Bearer ${token}`} : {}
    const response = await fetch(`https://api.github.com/repos/${match[1]}/${match[2]}`, {headers, redirect: 'error', signal: AbortSignal.timeout(5000)})
    if (!response.ok) return false
    const repo = await response.json()
    return repo.private === false && repo.visibility === 'public'
  } catch {
    return false
  }
}

function imageMatches(path, bytes) {
  if (/\.png$/iu.test(path)) return bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
  if (/\.webp$/iu.test(path)) return bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP'
  return bytes.subarray(0, 3).toString('hex') === 'ffd8ff'
}

export function declarationOnly({manifest, files}) {
  if (manifest.entry !== null || manifest.permissions.length || manifest.dependencies?.length) return false
  const contributions = manifest.contributes ?? {}
  if (Object.keys(contributions).length !== 1) return false
  const iconTheme = Boolean(contributions.iconThemes?.length)
  const declarations = iconTheme ? contributions.iconThemes : contributions.themes
  if (!declarations?.length) return false
  const themes = new Set(declarations.map(theme => theme.entry))
  if (![...themes].every(path => files.has(path))) return false
  const decode = new TextDecoder('utf-8', {fatal: true})
  for (const [path, bytes] of files) {
    if (path === 'manifest.json') continue
    try {
      if (themes.has(path)) {
        const document = JSON.parse(decode.decode(bytes))
        if (iconTheme) validateIconThemeDocument(document, bytes.length)
        else if (Object.keys(validateThemeDocument(document)).some(key => !['light', 'dark'].includes(key))) return false
      } else if (/\.(?:png|jpe?g|webp)$/iu.test(path)) {
        if (!imageMatches(path, bytes)) return false
      } else if (/(?:^|\/)(?:NOTICE\.txt|LICENSE(?:\.txt)?|README\.md)$/u.test(path)) {
        const text = decode.decode(bytes)
        if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(text)) return false
      } else {
        return false
      }
    } catch {
      return false
    }
  }
  return true
}

async function checkAssets(source, plugin) {
  for (const path of getAssetPaths(plugin)) {
    for (const directory of ['assets', `assets/${plugin.id}`]) {
      if (!(await lstat(join(source, directory))).isDirectory()) throw new Error('Invalid registry asset directory')
    }
    const bytes = await readBounded(join(source, path), assetLimit)
    if (!imageMatches(path, bytes)) throw new Error('Invalid plugin registry image')
  }
}

export async function scanSubmission({baseline, source, allowOrganizationUpdates = false, allowOfficialPackages = false, fetchAsset, checkRepository = publicRepository, prAuthor, changedAssets = []}) {
  const failures = []
  const warnings = []
  const checks = []
  const highRisk = new Set()
  const mergeBlocks = new Set()
  const login = loginPattern.test(prAuthor ?? '') ? prAuthor.toLowerCase() : undefined
  let classification = 'routine-update'
  const finish = () => submissionResult({classification, failures, warnings, checks, highRisk, mergeBlocks})
  try {
    for (const file of protectedFiles) {
      const [before, after] = await Promise.all([baseline, source].map(directory => readBounded(join(directory, file), packageLimit, true)))
      if (!sameBytes(before, after)) failures.push(`Protected file changed: ${file}`)
    }
    if (failures.length) return finish()
    const [before, after] = await Promise.all([baseline, source].map(loadRegistry))
    const repositories = new Map()
    const isPublic = repository => {
      if (!repositories.has(repository)) repositories.set(repository, checkRepository(repository))
      return repositories.get(repository)
    }
    for (const id of before.authors.keys()) if (!after.authors.has(id)) failures.push('An existing author cannot be removed')
    for (const id of before.plugins.keys()) if (!after.plugins.has(id)) failures.push('An existing plugin cannot be removed')
    let escalated = false
    let newPlugin = false
    let inspected = 0
    const changedAuthors = new Set()
    for (const [id, author] of after.authors) {
      const previous = before.authors.get(id)
      if (isDeepStrictEqual(previous, author)) continue
      changedAuthors.add(id)
      if ((author.organization || previous?.organization) && !allowOrganizationUpdates) failures.push('reserved organization namespace')
      if (author.organization || previous?.organization) mergeBlocks.add('受控组织作者需要维护者审核')
      if (!login || (previous ? !owns(previous, login) : !owns(author, login))) mergeBlocks.add('投稿人未匹配作者预先登记的 GitHub 身份，或新作者未登记投稿人的 GitHub 身份')
      if (previous && !isDeepStrictEqual(previous.maintainers, author.maintainers)) escalated = true
      if (!previous && author.maintainers?.some(person => person.github?.toLowerCase() !== login)) mergeBlocks.add('新作者文件登记了其他维护者')
      if (!previous) newPlugin = true
      checks.push({id, ownership: '作者资料变更'})
    }
    for (const asset of changedAssets) {
      const id = asset.split('/')[1]
      if (!getAssetPaths(after.plugins.get(id) ?? {}).has(asset) && !getAssetPaths(before.plugins.get(id) ?? {}).has(asset)) {
        failures.push('A changed image is not referenced by plugin metadata')
      }
    }
    for (const [id, plugin] of after.plugins) {
      const previous = before.plugins.get(id)
      const author = after.authors.get(plugin.author)
      const oldAuthor = before.authors.get(plugin.author)
      await checkAssets(source, plugin)
      for (const old of previous?.releases ?? []) {
        if (old.releaseUrl) continue
        const executable = old.format === 'bmplugin/1'
        const file = join('packages', id, `${old.version}.${executable ? 'bmplugin' : 'json'}`)
        const [original, candidate] = await Promise.all([baseline, source].map(directory => readBounded(join(directory, file), executable ? executablePackageLimit : packageLimit)))
        if (!sameBytes(original, candidate)) failures.push(`${id}@${old.version}: historical package bytes changed`)
      }
      const assetChanged = changedAssets.some(path => path.startsWith(`assets/${id}/`))
      if (isDeepStrictEqual(previous, plugin) && !changedAuthors.has(plugin.author) && !assetChanged) continue
      if ((author.organization || oldAuthor?.organization) && !allowOrganizationUpdates) failures.push('reserved organization namespace')
      if (author.organization || oldAuthor?.organization) mergeBlocks.add('受控组织插件需要维护者审核')
      if (!login || !owns(oldAuthor ?? author, login) || (previous?.maintainers?.length && !owns(previous, login))) {
        mergeBlocks.add('投稿人未匹配插件及作者已登记的 GitHub 身份')
      }
      if (!previous) newPlugin = true
      if (previous && (previous.author !== plugin.author || previous.publisher !== plugin.publisher || !isDeepStrictEqual(previous.maintainers, plugin.maintainers))) escalated = true
      if (!previous && plugin.maintainers?.some(person => person.github?.toLowerCase() !== login)) mergeBlocks.add('新插件登记了其他维护者')
      if (plugin.category !== 'theme') mergeBlocks.add('只有纯声明主题可自动合并')
      const publicSource = Boolean(plugin.repository) && await isPublic(plugin.repository)
      if (!publicSource) highRisk.add('缺少可验证的公开 repository')
      const releases = new Map(plugin.releases.map(release => [release.version, release]))
      const oldReleases = new Map(previous?.releases.map(release => [release.version, release]))
      for (const [version, old] of oldReleases) {
        if (!isDeepStrictEqual(old, releases.get(version))) failures.push(`${id}@${version}: historical release metadata changed or removed`)
      }
      const added = plugin.releases.filter(release => !oldReleases.has(release.version))
      if (!added.length) mergeBlocks.add('仅元数据或资源变更需要人工审核')
      for (const release of added.length ? added : plugin.releases.slice(0, 1)) {
        inspected++
        const label = `${id}@${release.version}`
        const latest = previous?.releases[0]
        if (added.length && latest && compareVersions(release.version, latest.version) <= 0) failures.push(`${label}: new version must be newer than current release`)
        const rows = permissionDiff(latest, release)
        const permissions = names(release)
        if (permissions.some(sensitive)) highRisk.add('包含敏感权限或非本地只读权限')
        if (latest && rows.some(row => row.change === 'expanded')) escalated = true
        if (rows.length) mergeBlocks.add('权限、平台或依赖范围发生变化')
        const domains = [...new Set(release.permissions.flatMap(permission =>
          [...(permission.scope?.allow ?? []).map(row => row.origin), ...(permission.scope?.origins ?? [])].map(origin => new URL(origin).hostname)))]
        const check = {id: label, ownership: '插件版本', rows, permissions, domains}
        checks.push(check)
        const officialPackage = allowOfficialPackages && allowOrganizationUpdates && author.organization?.official &&
          release.format === 'bmplugin/1' && !release.releaseUrl
        if (!release.releaseUrl && !officialPackage) {
          if (added.length) failures.push(`${label}: new releases require a hosted .bmplugin asset`)
          else mergeBlocks.add('未提供可审查的托管归档')
          continue
        }
        try {
          const bytes = officialPackage
            ? await readBounded(join(source, 'packages', id, `${release.version}.bmplugin`), executablePackageLimit)
            : await downloadReleaseAsset(release, fetchAsset)
          const archive = await verifyExecutableManifest(bytes, plugin, release)
          const scan = scanArchive(archive, {publicSource})
          check.methods = scan.methods
          check.obfuscation = scan.warnings.filter(message => /obfuscation/iu.test(message))
          failures.push(...scan.failures.map(message => `${label}: ${message}`))
          warnings.push(...scan.warnings.map(message => `${label}: ${message}`))
          if (archive.manifest.contributes?.deviceLayout) mergeBlocks.add('设备布局声明需要维护者审核')
          else if (!declarationOnly(archive)) mergeBlocks.add('归档含入口、权限、非主题能力或允许列表以外的文件')
          if (!latest && archive.manifest.entry !== null && (permissions.some(sensitive) || scan.methods.some(method => !/^(?:host\.getInfo|workspace\.getAppearance|(?:settings|storage)\.(?:get|read|scan)|(?:player|library|metadata|lyrics|chapters|statistics)\.(?:getState|getQueue|listPlaylists|listTracks|read|readCurrent|query))$/u.test(method)))) {
            highRisk.add('首次提交的可执行插件使用非只读能力')
          }
          check.smoke = scan.failures.length || scan.warnings.length ? {status: 'skipped', reason: '静态风险需人工复核'} : await sandboxSmoke(archive)
          if (check.smoke.status === 'failed') warnings.push(`${label}: sandbox smoke failed · ${check.smoke.reason}`)
        } catch (error) {
          const safe = /^Release asset (?:size or SHA-256 mismatch|download failed \(HTTP \d{3} or invalid size\)|exceeds its declared size)$/u
          const reason = safe.test(error.message) ? error.message : 'Invalid Release archive or manifest'
          failures.push(`${label}: ${error.message.startsWith('Executable manifest differs') ? 'Executable manifest differs from publication' : reason}`)
        }
      }
    }
    if (!inspected) mergeBlocks.add('没有可自动合并的插件版本')
    if (escalated) highRisk.add('permission-escalation · 权限、平台、依赖或维护归属扩大')
    classification = escalated ? 'permission-escalation' : newPlugin ? 'new-plugin' : 'routine-update'
  } catch (error) {
    failures.push(/^Invalid (?:organization author authorization|plugin publisher namespace|registry asset directory|plugin registry image)$/u.test(error.message) ? error.message : 'Invalid registry metadata, layout, or referenced files')
  }
  return finish()
}

function escapeMarkdown(value) {
  return String(value)
    .replace(new RegExp(token.source, 'giu'), '[redacted]')
    .replace(/\b(?:AKIA[A-Z0-9]{16}|(?:\d{1,3}\.){3}\d{1,3})\b/gu, '[redacted]')
    .replace(/[&<>`|@\\[\]*_]/gu, character => `&#${character.codePointAt(0)};`)
    .replace(/[\r\n]/gu, ' ')
}

const badge = {
  L0: '🟢 L0 · 自动合并候选',
  L1: '🟡 L1 · 低风险快审',
  L2: '🔴 L2 · 高敏权限需人工精审'
}

export function submissionReport({failures, warnings, checks, risk_level, auto_merge_eligible, reasons}) {
  const lines = ['<!-- bilimusic-submission-scan -->', `## ${badge[risk_level]}`, '', auto_merge_eligible ?
    '自动合并条件已满足。合并前将再次核对 PR 状态和提交 SHA。' : '需要人工处理。']
  for (const [heading, messages] of [['判定依据', reasons], ['阻断项', failures], ['人工复核提示', warnings]]) {
    if (messages.length) lines.push('', `### ${heading}`, '', ...messages.map(message => `- ${escapeMarkdown(message)}`))
  }
  for (const {id, ownership, rows, permissions, methods, domains, obfuscation, smoke} of checks) {
    lines.push('', `### ${escapeMarkdown(id)}`, '', ownership)
    if (!rows) continue
    const name = permission => PERMISSIONS.includes(permission) ? permission : '其他已声明权限'
    lines.push(
      `- 声明权限 · ${permissions.map(name).join('、') || '无'}`,
      `- SDK 方法 · ${methods?.join('、') || '无记录'}`,
      `- 外部域名 · ${domains.map(escapeMarkdown).join('、') || '无'}`,
      `- 反混淆 · ${obfuscation?.length ? '命中规则' : obfuscation ? '无告警' : '未完成'}`,
      `- 沙箱冒烟 · ${smoke ? [smoke.status, smoke.reason].filter(Boolean).join(' · ') : '未完成'}`
    )
    if (rows.length) {
      lines.push('', '| 权限或范围 | 原版本 | 投稿版本 | 变化 |', '| --- | --- | --- | --- |')
      for (const row of rows) {
        const summarize = value => value ? (Array.isArray(value) ?
          value.join(', ') : [value.required ? '必需' : '可选', (value.platforms ?? []).join(', '), ...(value.scope?.allow ?? []).map(item => item.methods.join('/'))].filter(Boolean).join(' · ')) : '—'
        const title = row.name === 'Platforms' ? row.name : row.name.startsWith('Dependency: ') ? '插件依赖' : name(row.name)
        lines.push(`| ${escapeMarkdown(title)} | ${escapeMarkdown(summarize(row.before))} | ${escapeMarkdown(summarize(row.after))} | ${row.change} |`)
      }
    } else lines.push('', '权限范围无变化。')
  }
  return lines.join('\n') + '\n'
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const {values} = parseArgs({
    options: {
      baseline: {type: 'string'},
      source: {type: 'string'},
      report: {type: 'string'},
      'pr-author': {type: 'string'},
      'allow-organization-updates': {type: 'boolean'},
      'allow-official-packages': {type: 'boolean'}
    }
  })
  if (!values.baseline || !values.source) throw new Error('Supply --baseline and --source registry directories')
  const result = await scanSubmission({
    baseline: values.baseline,
    source: values.source,
    prAuthor: values['pr-author'],
    allowOrganizationUpdates: values['allow-organization-updates'],
    allowOfficialPackages: values['allow-official-packages']
  })
  const report = submissionReport(result)
  if (values.report) await writeFile(values.report, report)
  else console.log(report)
  process.exitCode = result.failures.length ? 1 : 0
}
