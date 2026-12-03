import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {cp, mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {buildPluginArchive} from '../plugins/lib/archive.mjs'
import {sandboxSmoke} from '../plugins/sandbox-smoke.mjs'
import {permissionDiff, scanArchive, scanSubmission, submissionReport} from '../plugins/scan-submission.mjs'

const json = value => JSON.stringify(value, null, 2)
const organization = {schemaVersion: 1, organizations: [{id: 'bilimusic', name: 'BiliMusic', official: true, authors: ['bilimusic']}]}
const author = {id: 'community', name: 'Community maintainer', description: 'Community plugins', maintainers: [{name: 'Community maintainer', github: 'contributor'}]}
const entry = {id: 'community.demo', name: 'Demo', description: 'Community demo', author: author.id, category: 'tool', keywords: [], repository: 'https://github.com/example/demo'}
const version = '1.0.0'
const url = version => `https://github.com/example/demo/releases/download/v${version}/demo.bmplugin`
const request = (pathPrefix = '/v1', methods = ['GET'], origin = 'https://example.com') => ({name: 'http.request', scope: {allow: [{origin, pathPrefix, methods}]}})
const fileWrite = (...types) => ({name: 'files.write', scope: {types}})
const fileName = join('packages', entry.id, 'plugin.json')

function release(version, permissions = [], options = {}) {
  const manifest = {id: entry.id, version, hostApiVersion: 2, format: 'bmplugin/1', minAppVersion: '0.5.0', platforms: ['macos'], entry: 'code/main.js', permissions, ...options.manifest}
  const built = buildPluginArchive(
    new Map([
      ['manifest.json', Buffer.from(json(manifest))],
      ...(manifest.entry ? [[manifest.entry, Buffer.from(options.code ?? 'export function activate(sdk) {}')]] : []),
      ...(options.files ?? [])
    ])
  )
  const fields = Object.fromEntries(Object.entries(manifest).filter(([key]) => !['id', 'entry', 'contributes'].includes(key)))
  const bytes = options.invalid ? Buffer.from('not a zip') : built
  return {bytes, metadata: {...fields, releaseUrl: url(version), sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length, changelog: ['Updates'], ...options.metadata}}
}

async function fixture(t, starting) {
  const root = await mkdtemp(join(tmpdir(), 'plugin-scan-'))
  t.after(() => rm(root, {recursive: true, force: true}))
  const baseline = join(root, 'base')
  const source = join(root, 'head')
  await mkdir(join(baseline, 'authors'), {recursive: true})
  await mkdir(join(baseline, 'packages', entry.id), {recursive: true})
  await writeFile(join(baseline, 'organizations.json'), json(organization))
  await writeFile(join(baseline, 'authors', 'community.json'), json(author))
  if (starting) await writeFile(join(baseline, fileName), json({...entry, releases: [starting.metadata]}))
  await cp(baseline, source, {recursive: true})
  if (!starting) await rm(join(baseline, 'packages', entry.id), {recursive: true})
  return {
    baseline,
    source,
    setPlugin: (releases, extra = {}) => writeFile(join(source, fileName), json({...entry, ...extra, releases})),
    scan: (next, options = {}) =>
      scanSubmission({
        baseline,
        source,
        checkRepository: async () => true,
        prAuthor: 'Contributor',
        fetchAsset: async asset => (asset.href === next?.metadata.releaseUrl ? new Response(next.bytes) : new Response(null, {status: 404})),
        ...options
      })
  }
}

test('new, routine and elevated submissions report scope and ownership', async t => {
  const first = release(version, [request()])
  const newPlugin = await fixture(t)
  await newPlugin.setPlugin([first.metadata])
  assert.equal((await newPlugin.scan(first)).classification, 'new-plugin')
  const existing = await fixture(t, first)
  const narrowed = release('1.1.0', [request('/v1/music')])
  await existing.setPlugin([narrowed.metadata, first.metadata])
  const routine = await existing.scan(narrowed)
  assert.deepEqual(routine.failures, [])
  assert.equal(routine.classification, 'routine-update')
  const expanded = release('1.2.0', [request('/v1', ['GET', 'POST'])])
  await existing.setPlugin([expanded.metadata, first.metadata], {maintainers: [{name: 'Maintainer', github: 'contributor'}]})
  const escalated = await existing.scan(expanded)
  assert.deepEqual(escalated.failures, [])
  assert.equal(escalated.classification, 'permission-escalation')
  const report = submissionReport(escalated)
  for (const expected of ['POST', '权限或范围', 'example.com', '🔴 L2']) assert.ok(report.includes(expected))
  await existing.setPlugin([first.metadata], {maintainers: [{name: 'Maintainer'}]})
  assert.equal((await existing.scan()).classification, 'permission-escalation')
})

test('expansion includes separate domain, path, method, account, file, platform and dependency scopes', () => {
  const baseline = release(version, [request(), {name: 'accounts.request', scope: {routes: ['music.list']}}, fileWrite('text/plain')]).metadata
  const variants = [request('/v1', ['GET'], 'https://elsewhere.example'), request('/'), request('/v11'), request('/v1', ['GET', 'POST']), {name: 'accounts.request', scope: {routes: ['music.list', 'music.write']}}, fileWrite('text/plain', 'text/csv'), {name: 'clipboard.write'}]
  for (const permission of variants) {
    const permissions = [...baseline.permissions.filter(item => item.name !== permission.name), permission]
    assert.ok(
      permissionDiff(baseline, {...baseline, permissions}).some(row => row.change === 'expanded'),
      JSON.stringify(permission)
    )
  }
  assert.ok(permissionDiff(baseline, {...baseline, platforms: ['macos', 'windows']}).some(row => row.change === 'expanded'))
  assert.ok(permissionDiff(baseline, {...baseline, dependencies: [{id: 'example.library', range: '^1.0.0'}]}).some(row => row.change === 'expanded'))
  assert.ok(permissionDiff(baseline, {...baseline, dependencies: [{id: 'example.library', range: '^1.0.0', optional: true}]}).every(row => row.change !== 'expanded'))
  assert.ok(permissionDiff({...baseline, permissions: [{...fileWrite('text/plain'), required: false}]}, {...baseline, permissions: [fileWrite('text/plain')]}).some(row => row.change === 'expanded'))
})

test('ordinary submissions cannot edit whitelist, join it, or create a plugin under an existing official namespace', async t => {
  const first = release(version)
  const fixtures = await fixture(t, first)
  const source = fixtures.source
  await writeFile(join(source, 'organizations.json'), json({...organization, organizations: []}))
  assert.match((await fixtures.scan()).failures.join(), /Protected file changed: organizations/)
  await writeFile(join(source, 'organizations.json'), json(organization))
  await writeFile(join(source, 'authors', 'community.json'), json({...author, organization: 'bilimusic'}))
  assert.match((await fixtures.scan()).failures.join(), /organization author authorization/)
  await writeFile(join(source, 'authors', 'community.json'), json(author))
  await writeFile(join(fixtures.baseline, 'authors', 'bilimusic.json'), json({...author, id: 'bilimusic', organization: 'bilimusic'}))
  await cp(join(fixtures.baseline, 'authors', 'bilimusic.json'), join(source, 'authors', 'bilimusic.json'))
  await mkdir(join(source, 'packages', 'bilimusic.spoof'))
  await writeFile(join(source, 'packages', 'bilimusic.spoof', 'plugin.json'), json({...entry, id: 'bilimusic.spoof', author: 'bilimusic', releases: [first.metadata]}))
  assert.match((await fixtures.scan(first)).failures.join(), /reserved organization namespace/)
})

test('registry rejects changed history, mismatched bytes, malformed archives, and differing manifests', async t => {
  const first = release(version)
  const fixtures = await fixture(t, first)
  const changed = {...first.metadata, changelog: ['Overwritten history']}
  await fixtures.setPlugin([changed])
  assert.match((await fixtures.scan()).failures.join(), /historical release metadata changed/)
  const candidate = release('1.1.0')
  await fixtures.setPlugin([{...candidate.metadata, sha256: 'a'.repeat(64)}, first.metadata])
  assert.match((await fixtures.scan(candidate)).failures.join(), /SHA-256 mismatch/)
  await fixtures.setPlugin([candidate.metadata, first.metadata])
  assert.match((await fixtures.scan()).failures.join(), /HTTP 404/)
  const bad = release('1.1.0', [], {invalid: true})
  await fixtures.setPlugin([bad.metadata, first.metadata])
  assert.match((await fixtures.scan(bad)).failures.join(), /Invalid Release archive/)
  const wrong = release('1.1.0', [], {metadata: {minAppVersion: '0.5.1'}})
  await fixtures.setPlugin([wrong.metadata, first.metadata])
  assert.match((await fixtures.scan(wrong)).failures.join(), /manifest differs/)
  const {releaseUrl, sha256, size, ...local} = candidate.metadata
  await fixtures.setPlugin([local, first.metadata])
  assert.match((await fixtures.scan()).failures.join(), /require a hosted/)
  await fixtures.setPlugin([{...candidate.metadata, releaseUrl: 'https://example.invalid/file.bmplugin'}, first.metadata])
  assert.ok((await fixtures.scan()).failures.length)
})

test('archive checks block direct host access, dynamic code, CSP bypass, credentials, and missing SDK permissions', () => {
  const inspect = (path, text, permissions = []) => scanArchive({manifest: {permissions}, files: new Map([[path, Buffer.from(text)]])})
  for (const [path, code, expected] of [
    ['code/main.js', 'window.__TAURI__', /Direct Tauri/],
    ['assets/helper.js', 'globalThis["__TAURI_INTERNALS__"]', /Direct Tauri/],
    ['code/main.js', '(0, eval)("1")', /Dynamic/],
    ['code/main.js', 'new Function("return 1")', /Dynamic/],
    ['views/x.html', '<script>window.x=1</script>', /Inline script/],
    ['views/x.html', '<button ONCLICK = "run()">', /Inline event/],
    ['views/x.html', '<script src="view.js">run()</script>', /Inline script/],
    ['views/x.html', '<iframe srcdoc="text">', /Inline executable/],
    ['views/x.css', 'a{background:url(javascript:run())}', /Inline executable/],
    ['views/x.css', `/* ${['ghp', 'a'.repeat(30)].join('_')} */`, /credential/],
    ['views/x.html', `<!-- ${['npm', 'b'.repeat(30)].join('_')} -->`, /credential/],
    ['code/main.js', `const s = "${['BEGIN', 'PRIVATE', 'KEY'].join(' ')}";`, /credential/],
    ['code/main.js', 'export function activate(context) { context.player.getState() }', /player.read/],
    ['code/main.js', 'export function activate(sdk) { const {accounts: a} = sdk; a.request({}) }', /accounts.request/]
  ])
    assert.match(inspect(path, code).failures.join(), expected)
  assert.deepEqual(inspect('code/main.js', 'sdk.player.getState()', [{name: 'player.read'}]).failures, [])
  assert.deepEqual(inspect('views/x.html', '<script type="module" src="view.js"></script>').failures, [])
  const obscured = inspect('views/view.js', `const text = "${'\\x61'.repeat(26)}"`)
  assert.deepEqual(obscured.failures, [])
  assert.match(obscured.warnings.join(), /obfuscation/)
  assert.match(inspect('views/view.js', '/*' + 'a'.repeat(30000) + '*/').warnings.join(), /long bundled lines/)
})

function themeRelease(version, extra = {}) {
  const entry = 'themes/colors.json'
  return release(version, extra.permissions ?? [], {
    manifest: {entry: null, contributes: {themes: [{id: 'colors', title: 'Colors', entry}]}},
    files: [[entry, Buffer.from('{"light":{"accent":"#aabbcc"}}')], ...(extra.files ?? [])]
  })
}

test('only zero-permission declarative themes owned by the PR submitter can auto-merge', async t => {
  const fixtureData = await fixture(t)
  const first = themeRelease('1.0.0')
  await fixtureData.setPlugin([first.metadata], {category: 'theme'})
  const l0 = await fixtureData.scan(first)
  assert.equal(l0.risk_level, 'L0')
  assert.equal(l0.auto_merge_eligible, true)
  assert.match(submissionReport(l0), /🟢 L0/)
  for (const prAuthor of [undefined, 'different-author']) {
    assert.equal((await fixtureData.scan(first, {prAuthor})).auto_merge_eligible, false)
  }
  const privateSource = await fixtureData.scan(first, {checkRepository: async () => false})
  assert.equal(privateSource.risk_level, 'L2')
  assert.match(privateSource.reasons.join(), /公开 repository/)
  await rm(join(fixtureData.baseline, 'authors', 'community.json'))
  assert.equal((await fixtureData.scan(first)).auto_merge_eligible, true)

  const existing = await fixture(t, first)
  const update = themeRelease('1.1.0')
  await existing.setPlugin([update.metadata, first.metadata], {category: 'theme'})
  assert.equal((await existing.scan(update)).auto_merge_eligible, true)
  assert.equal((await existing.scan(update, {prAuthor: 'different-author'})).auto_merge_eligible, false)
  const takeover = {...author, maintainers: [{name: 'Other', github: 'different-author'}]}
  await writeFile(join(existing.source, 'authors', 'community.json'), JSON.stringify(takeover))
  assert.equal((await existing.scan(update, {prAuthor: 'different-author'})).auto_merge_eligible, false)
})

test('active or non-allowlisted theme assets and sensitive scopes never auto-merge', async t => {
  const fixtures = await fixture(t)
  for (const extension of ['js', 'mjs', 'cjs', 'html', 'htm', 'wasm', 'svg', 'woff2', 'json']) {
    const candidate = themeRelease('1.0.0', {files: [[`assets/unexpected.${extension}`, Buffer.from('{}')]]})
    await fixtures.setPlugin([candidate.metadata], {category: 'theme'})
    assert.equal((await fixtures.scan(candidate)).auto_merge_eligible, false, extension)
  }
  for (const permission of [request(), {name: 'accounts.connect', scope: {providers: ['music']}}, fileWrite('text/plain'), {name: 'audio.capture'}, {name: 'files.read'}]) {
    const candidate = release('1.0.0', [permission])
    await fixtures.setPlugin([candidate.metadata])
    assert.equal((await fixtures.scan(candidate)).risk_level, 'L2', permission.name)
  }
})

test('clean local read update is L1, added permissions and AST or smoke findings are L2', async t => {
  const original = release('1.0.0', [{name: 'player.read'}])
  const fixtures = await fixture(t, original)
  const next = release('1.1.0', [{name: 'player.read'}], {code: 'export function activate(sdk) { sdk.player.getState() }'})
  await fixtures.setPlugin([next.metadata, original.metadata])
  const clean = await fixtures.scan(next)
  assert.equal(clean.risk_level, 'L1')
  assert.equal(clean.auto_merge_eligible, false)
  assert.match(submissionReport(clean), /沙箱冒烟 · passed/)
  assert.match(submissionReport(clean), /player\.getState/)
  const expanded = release('1.1.0', [{name: 'player.read'}, {name: 'library.read'}])
  await fixtures.setPlugin([expanded.metadata, original.metadata])
  const escalation = await fixtures.scan(expanded)
  assert.equal(escalation.risk_level, 'L2')
  assert.match(escalation.reasons.join(), /permission-escalation/)

  for (const [code, reason] of [
    ['eval("1")', /Dynamic/],
    ['new Function("return 1")', /Dynamic/],
    ['globalThis["fe" + "tch"]("https://example.com")', /network/],
    ['navigator.sendBeacon("https://example.com")', /network/],
    ['import(path)', /Dynamic import/],
    ['setTimeout("run()", 10)', /String timer/],
    ['const _0x432a = 1', /obfuscation/],
    ['export function activate({library: {listPlaylists}}) { listPlaylists() }', /library.read/],
    ['export function activate() { throw new Error("private plugin text") }', /sandbox smoke failed/]
  ]) {
    const candidate = release('1.1.0', [{name: 'player.read'}], {code})
    await fixtures.setPlugin([candidate.metadata, original.metadata])
    const result = await fixtures.scan(candidate)
    assert.equal(result.risk_level, 'L2', code)
    assert.match([...result.failures, ...result.warnings].join(), reason)
    assert.doesNotMatch(submissionReport(result), /private plugin text/)
  }
})

test('isolated smoke loads clean modules and blocks loops and forbidden runtime globals', async () => {
  const run = source => sandboxSmoke({manifest: {entry: 'code/main.js', permissions: []}, files: new Map([
    ['code/main.js', Buffer.from(source)],
    ['code/helper.js', Buffer.from('export const safe = () => 1')]
  ])})
  assert.deepEqual(await run('import {safe} from "./helper.js"; export async function activate() { await safe() }'), {status: 'passed'})
  const outcomes = await Promise.all([
    run('export function activate() { while (true) {} }'),
    run('export function activate() { return process }'),
    run('export function activate() { try { __TAURI__ } catch {} }')
  ])
  assert.match(outcomes[0].reason, /1500 ms/)
  for (const outcome of outcomes.slice(1)) assert.match(outcome.reason, /Unavailable host/)
})

test('a zero-permission vector icon theme qualifies for L0 and invalid paths fail archive validation', async t => {
  const path = 'icons/demo.json'
  const make = (d, files = []) => release(version, [], {
    manifest: {entry: null, contributes: {iconThemes: [{id: 'demo', title: 'Icons', entry: path}]}},
    files: [[path, Buffer.from(json({format: 'vector-v1', icons: {play: [d]}}))], ...files]
  })
  const data = await fixture(t)
  const first = make('M0 0 L10 5 L0 10Z', [['icons/LICENSE.txt', Buffer.from('License')]])
  await data.setPlugin([first.metadata], {category: 'theme'})
  const result = await data.scan(first)
  assert.equal(result.risk_level, 'L0')
  assert.equal(result.auto_merge_eligible, true)
  assert.throws(() => make('M0 0 X10 5'), /Invalid plugin icon theme/)
  assert.throws(() => make('M0 0 <script>run()</script>'), /Invalid plugin icon theme/)
  for (const ext of ['js', 'html', 'svg', 'wasm']) {
    const extra = make('M0 0 L10 5Z', [[`assets/extra.${ext}`, Buffer.from('extra')]])
    await data.setPlugin([extra.metadata], {category: 'theme'})
    assert.equal((await data.scan(extra)).auto_merge_eligible, false)
  }
})

function deviceLayoutRelease(overrides = {}, title = 'Safe area') {
  return release(version, [], {
    manifest: {
      entry: null,
      minAppVersion: '0.5.2',
      platforms: ['android', 'harmony'],
      contributes: {deviceLayout: {safeArea: {title}}},
      ...overrides
    }
  })
}

test('a valid declarative device layout passes the submission scan and requires manual review', async t => {
  const data = await fixture(t)
  const candidate = deviceLayoutRelease()
  await data.setPlugin([candidate.metadata], {category: 'theme'})
  const result = await data.scan(candidate)
  assert.deepEqual(result.failures, [])
  assert.deepEqual(result.warnings, [])
  assert.equal(result.risk_level, 'L1')
  assert.equal(result.auto_merge_eligible, false)
  assert.deepEqual(result.reasons, ['设备布局声明需要维护者审核'])
  for (const platform of ['android', 'harmony']) {
    assert.doesNotThrow(() => deviceLayoutRelease({platforms: [platform]}, 'A'.repeat(160)))
  }
})

test('device layouts reject incompatible SDK versions, app versions and platforms', () => {
  for (const overrides of [{hostApiVersion: 1}, {minAppVersion: '0.5.1'}, {platforms: ['macos', 'windows']}]) {
    assert.throws(() => deviceLayoutRelease(overrides), /Device layout requires SDK v2, app 0\.5\.2 and a supported platform/)
  }
})

test('device layouts reject empty, whitespace-only and oversized safe-area titles', () => {
  for (const title of ['', ' \u3000 ', 'A'.repeat(161)]) {
    assert.throws(() => deviceLayoutRelease({}, title), /Invalid plugin manifest/)
  }
})

test('only an explicitly authorized official scan accepts a checked-in device layout archive', async t => {
  const data = await fixture(t)
  await rm(join(data.source, 'packages', entry.id), {recursive: true})
  const registry = new URL('../../plugins/', import.meta.url)
  for (const directory of [data.baseline, data.source]) {
    await cp(new URL('authors/bilimusic.json', registry), join(directory, 'authors', 'bilimusic.json'))
  }
  const path = 'packages/bilimusic.safe-area'
  const destination = join(data.source, path)
  await cp(new URL(`${path}/`, registry), destination, {recursive: true})
  const scan = options => data.scan(undefined, {prAuthor: 'licpp', ...options})
  assert.match((await scan({allowOrganizationUpdates: true})).failures.join(), /require a hosted/)
  assert.match((await scan({allowOfficialPackages: true})).failures.join(), /reserved organization namespace/)
  const options = {allowOrganizationUpdates: true, allowOfficialPackages: true}
  const result = await scan(options)
  assert.deepEqual(result.failures, [])
  assert.deepEqual(result.warnings, [])
  assert.equal(result.risk_level, 'L1')
  assert.equal(result.auto_merge_eligible, false)
  const archive = join(destination, '1.0.0.bmplugin')
  const bytes = await readFile(archive)
  await writeFile(archive, bytes.subarray(0, -1))
  assert.match((await scan(options)).failures.join(), /Invalid Release archive or manifest/)
})

test('vector icon packages accept explicit path paints and reject unsupported paint syntax', async t => {
  const fixtures = await fixture(t)
  const entry = 'icons/atom.json'
  const document = paint => ({format: 'vector-v1', icons: {play: [{d: 'M1 1h11v11Z', ...paint}]}})
  const candidate = release('1.0.0', [], {
    manifest: {entry: null, contributes: {iconThemes: [{id: 'atom', title: 'Atom', entry}]}},
    files: [[entry, Buffer.from(json(document({fill: '#b11', darkFill: '#FF8FB8CC', stroke: 'none', darkStroke: 'currentColor', strokeWidth: 1.5, opacity: .8})))]]
  })
  await fixtures.setPlugin([candidate.metadata], {category: 'theme'})
  const scanned = await fixtures.scan(candidate)
  assert.equal(scanned.risk_level, 'L0')
  assert.equal(scanned.auto_merge_eligible, true)
  for (const paint of [
    {fill: 'url(#paint)'}, {darkFill: 'var(--paint)'}, {stroke: 'rgb(1,2,3)'}, {darkStroke: '#abcd'},
    {fill: '#ab\n'}, {stroke: '#1234567890'}, {fill: 'CURRENTCOLOR'}, {strokeWidth: 0}, {strokeWidth: '1.5'}
  ]) {
    assert.throws(
      () => release('1.0.0', [], {
        manifest: {entry: null, contributes: {iconThemes: [{id: 'atom', title: 'Atom', entry}]}},
        files: [[entry, Buffer.from(json(document(paint)))]]
      }),
      /Invalid plugin icon theme/,
      JSON.stringify(paint)
    )
  }
})
