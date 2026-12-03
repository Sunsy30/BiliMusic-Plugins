import {execFile, spawn} from 'node:child_process'
import {createHash} from 'node:crypto'
import {cp, lstat, mkdtemp, readFile, readdir, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'
import {fileURLToPath, pathToFileURL} from 'node:url'
import {setTimeout as delay} from 'node:timers/promises'
import {isDeepStrictEqual, promisify} from 'node:util'
import {buildDesktopV4, renewDesktopV4, verifyDesktopV4Snapshot} from './catalog.mjs'
import {desktopSnapshotLifetime} from './schema.mjs'

const exec = promisify(execFile)
const metadata = ['index-v4.json', 'catalog-v4.json', 'trust-desktop.json']
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const digestFiles = async (dir, files = metadata) => Object.fromEntries(await Promise.all(files.map(async name => [name, hash(await readFile(join(dir, name)))])))
const equals = isDeepStrictEqual
const withoutDates = ({issuedAt, expiresAt, revision, ...content}) => content
const fixedMirror = 'https://gitee.com/yoaker/BiliMusic-Plugins.git'
const allowedFile = /^(?:packages\/[a-z0-9.-]+\/[0-9.]+\/[a-f0-9]{64}\.bmplugin|assets\/[a-z0-9.-]+\/[a-z0-9][a-z0-9.-]*\.(?:png|jpe?g|webp))$/u

async function publicationFiles(directory, prefix = '') {
  const files = []
  for (const name of await readdir(join(directory, prefix))) {
    const path = prefix + name
    const stat = await lstat(join(directory, path))
    if (stat.isDirectory()) files.push(...await publicationFiles(directory, path + '/'))
    else if (stat.isFile() && (metadata.includes(path) || allowedFile.test(path))) files.push(path)
    else throw new Error('Unexpected candidate file')
  }
  return files.sort()
}

export async function preparePublication({source, previous, output, privateKey, recoveryPublicKey, trust, dryRun, mode, revoke}) {
  const verify = (directory, allowExpired = false) => verifyDesktopV4Snapshot({directory, recoveryPublicKey, allowExpired})
  const active = await verify(previous, true)
  const revision = active.catalog.revision + 1
  const keys = {privateKey, recoveryPublicKey, previous, output}
  if (mode === 'renew' || revoke) {
    if (!await renewDesktopV4({...keys, revoke})) return {active, status: 'current'}
  } else {
    await buildDesktopV4({...keys, source, trust, revision, retainRevocations: true, retainOfficialHistory: true,
      expiresAt: Math.floor(Date.now() / 1000) + desktopSnapshotLifetime})
  }
  const candidate = await verify(output)
  if (candidate.catalog.epoch !== active.catalog.epoch || candidate.catalog.revision !== revision ||
      candidate.catalog.issuedAt < active.catalog.issuedAt || candidate.catalog.expiresAt < active.catalog.expiresAt) {
    throw new Error('Candidate did not advance the active revision and signing window')
  }
  const files = await publicationFiles(output)
  const next = await digestFiles(output, files)
  if (!dryRun && mode === 'build' && !revoke &&
      equals(withoutDates(candidate.catalog), withoutDates(active.catalog)) && candidate.trustDigest === active.trustDigest) {
    const [previousIndex, nextIndex] = await Promise.all([previous, output].map(async dir => JSON.parse(await readFile(join(dir, 'index-v4.json')))))
    const assets = files.filter(name => !metadata.includes(name))
    if (equals(withoutDates(previousIndex), withoutDates(nextIndex)) &&
        equals(await digestFiles(previous, assets), Object.fromEntries(assets.map(name => [name, next[name]])))) {
      return {active, status: 'current'}
    }
  }
  return {active, candidate, files, next, status: 'candidate'}
}

function quietExec(command, args, options, failure) {
  return exec(command, args, {timeout: 90_000, ...options}).catch(() => { throw new Error(failure) })
}

function sshCommand(args, input, phase) {
  return new Promise((resolveResult, reject) => {
    const fail = () => reject(new Error(`Website SSH ${phase} failed`))
    const child = spawn('/usr/bin/ssh', args, {env: {PATH: '/usr/bin:/bin', LANG: 'C'}, stdio: ['pipe', 'pipe', 'ignore'], timeout: 120_000, killSignal: 'SIGKILL'})
    let text = ''
    child.stdout.setEncoding('utf8').on('data', chunk => {
      text += chunk
      if (text.length > 4096) child.kill('SIGKILL')
    })
    child.stdin.on('error', fail)
    child.on('error', fail)
    child.on('close', status => {
      if (status !== 0) return fail()
      try {
        resolveResult(JSON.parse(text))
      } catch {
        fail()
      }
    })
    child.stdin.end(JSON.stringify(input))
  })
}

function requireValue(env, key) {
  const value = env[key]
  if (!value || !value.trim()) throw new Error(`Missing environment setting ${key}`)
  return value
}

async function transport(env, temp) {
  const value = key => requireValue(env, key)
  const websiteUrl = value('PLUGIN_WEBSITE_URL')
  const mirrorUrl = value('PLUGIN_MIRROR_URL')
  const mirrorGit = value('PLUGIN_MIRROR_GIT')
  if (websiteUrl !== 'https://bilimusic.cn/plugin-registry' ||
      mirrorUrl !== 'https://gitee.com/yoaker/BiliMusic-Plugins/raw/main/plugin-registry' || mirrorGit !== fixedMirror) {
    throw new Error('Unexpected production endpoint configuration')
  }
  const host = value('RELEASE_SSH_HOST').trim()
  const user = value('RELEASE_SSH_USER').trim()
  const root = value('PLUGIN_WEBSITE_ROOT').trim()
  if (!/^[a-z\d][a-z\d.-]*$/iu.test(host) || !/^[a-z0-9_][a-z0-9._-]*$/iu.test(user) || !root.startsWith('/')) throw new Error('Invalid website deployment configuration')
  const key = join(temp, 'ssh.key')
  const known = join(temp, 'known_hosts')
  const askpass = join(temp, 'gitee-askpass')
  const recoveryPublicKey = join(temp, 'recovery.pub')
  const privateKey = join(temp, 'signing.key')
  const trust = join(temp, 'trust-desktop.json')
  const secretFile = (file, name) => writeFile(file, value(name).trimEnd() + '\n', {mode: 0o600, flag: 'wx'})
  await Promise.all([
    secretFile(key, 'RELEASE_SSH_PRIVATE_KEY'), secretFile(known, 'RELEASE_SSH_KNOWN_HOSTS'),
    secretFile(privateKey, 'PLUGIN_V4_SIGNING_PRIVATE_KEY'), secretFile(recoveryPublicKey, 'PLUGIN_V4_RECOVERY_PUBLIC_KEY'),
    secretFile(trust, 'PLUGIN_V4_TRUST_DESKTOP_JSON'),
    writeFile(askpass, '#!/bin/sh\ncase "$1" in\n  *Username*) printf "%s\\n" yoaker;;\n  *Password*) printf "%s\\n" "$GITEE_TOKEN";;\n  *) exit 1;;\nesac\n', {mode: 0o700, flag: 'wx'})
  ])
  const script = await readFile(new URL('./publish-website.py', import.meta.url), 'utf8')
  const quote = part => "'" + part.replaceAll("'", "'\\''") + "'"
  const website = (action, input) => sshCommand([
    '-F', '/dev/null', '-i', key, '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=12',
    '-o', 'StrictHostKeyChecking=yes', '-o', `UserKnownHostsFile=${known}`, '-o', 'GlobalKnownHostsFile=/dev/null',
    '--', `${user}@${host}`, ['python3', '-c', script, root, action].map(quote).join(' ')
  ], input, action)
  const checkout = join(temp, 'mirror')
  const previous = join(checkout, 'plugin-registry')
  const gitEnv = {PATH: '/usr/bin:/bin', HOME: temp, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ALLOW_PROTOCOL: 'https',
    GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: askpass, GITEE_TOKEN: value('GITEE_TOKEN')}
  const git = (args, label, cwd = checkout) => quietExec('git', args, {cwd, env: gitEnv}, `Gitee ${label} failed`)
  const push = (head, dryRun = false) => git(['push', ...(dryRun ? ['--dry-run'] : []), 'origin', `${head}:refs/heads/main`], dryRun ? 'authenticated receive-pack probe' : 'push')
  const commit = message => git(['-c', 'user.name=BiliMusic Plugin Catalog', '-c', 'user.email=plugin-catalog@bilimusic.cn', 'commit', '-m', message], 'commit')
  const verify = async (url, expected, allowExpired) => {
    for (let attempt = 1; attempt <= 6; attempt++) {
      try {
        const seen = await verifyDesktopV4Snapshot({url, recoveryPublicKey, allowExpired})
        if (equals(seen, expected)) return
      } catch {
        // Remote errors may carry endpoint or response details. Log only the stage.
      }
      if (attempt < 6) await delay(4000)
    }
    throw new Error(url === websiteUrl ? 'Public website snapshot verification failed' : 'Public Gitee snapshot verification failed')
  }
  let previousHead
  return {privateKey, recoveryPublicKey, trust, previous, website,
    async clone() {
      await git(['clone', '--quiet', '--single-branch', '--branch', 'main', '--', mirrorGit, checkout], 'clone', temp)
      previousHead = (await git(['rev-parse', 'HEAD'], 'resolve current revision')).stdout.trim()
    },
    verifyWebsite: (expected, expired) => verify(websiteUrl, expected, expired),
    // Use Gitee's public raw host directly to avoid following arbitrary redirects.
    verifyMirror: (expected, expired) => verify(mirrorUrl.replace('://gitee.com/', '://raw.giteeusercontent.com/'), expected, expired),
    probeMirror: () => push('HEAD', true),
    async commitCandidate(output, files, revision) {
      for (const path of files) await cp(join(output, path), join(previous, path), {recursive: false})
      await git(['add', '--', 'plugin-registry'], 'stage')
      await commit(`Publish v4 plugin catalog revision ${revision}`)
      return (await git(['rev-parse', 'HEAD'], 'resolve revision')).stdout.trim()
    },
    push,
    async rollbackMirror(revision) {
      const live = (await git(['ls-remote', '--exit-code', 'origin', 'refs/heads/main'], 'check rollback head')).stdout.trim().split(/\s/u)[0]
      if (live === previousHead) return
      if (live !== revision) throw new Error('Gitee advanced during rollback')
      await git(['revert', '--no-commit', revision], 'prepare rollback')
      await commit('Restore previous verified v4 plugin catalog')
      await push('HEAD')
    }
  }
}

export async function runPublication({source, output, dryRun, mode = 'build', revoke, remote, phase = () => {}}) {
  phase('loading published snapshots')
  await remote.clone()
  const {previous, recoveryPublicKey, privateKey, trust} = remote
  const active = await verifyDesktopV4Snapshot({directory: previous, recoveryPublicKey, allowExpired: true})
  const baseline = await digestFiles(previous)
  await Promise.all([remote.verifyWebsite(active, true), remote.verifyMirror(active, true), remote.website('check', {previous: baseline})])
  phase('building and verifying candidate')
  const {status, candidate, files, next} = await preparePublication({source, previous, output, recoveryPublicKey, privateKey, trust, dryRun, mode, revoke})
  if (status === 'current') return {status, epoch: active.catalog.epoch, revision: active.catalog.revision, dry_run: dryRun}
  const summary = {status: dryRun ? 'verified' : 'published', dry_run: dryRun, mode: revoke ? 'revoke' : mode,
    epoch: candidate.catalog.epoch, previous_revision: active.catalog.revision, revision: candidate.catalog.revision,
    catalog_sha256: candidate.catalogDigest, index_sha256: candidate.indexDigest, trust_sha256: candidate.trustDigest,
    files: files.length, plugins: candidate.catalog.plugins.length}
  if (dryRun) {
    phase('checking Gitee receive-pack without a push')
    await remote.probeMirror()
    phase('rechecking unchanged public snapshots')
    await Promise.all([remote.verifyWebsite(active, true), remote.verifyMirror(active, true), remote.website('check', {previous: baseline})])
    return summary
  }

  phase('staging candidate')
  const digests = {previous: baseline, next: Object.fromEntries(metadata.map(name => [name, next[name]]))}
  const payload = {}
  for (const path of files) {
    payload[path] = {hash: next[path], content: (await readFile(join(output, path))).toString('base64')}
  }
  const staged = await remote.website('stage', {...digests, files: payload})
  const transaction = {...digests, ...staged}
  let commit
  let activated = false
  try {
    phase('pushing Gitee and checking its public snapshot')
    commit = await remote.commitCandidate(output, files, candidate.catalog.revision)
    await remote.push(commit)
    await remote.verifyMirror(candidate)
    phase('activating the staged website and verifying both endpoints')
    await remote.website('activate', transaction)
    await Promise.all([remote.verifyWebsite(candidate), remote.verifyMirror(candidate)])
    activated = true
  } catch (error) {
    phase('restoring previous publication')
    const rollback = await Promise.allSettled([remote.website('rollback', transaction), commit && remote.rollbackMirror(commit)])
    if (rollback.some(result => result.status === 'rejected')) throw new Error('Publication failed and rollback needs maintainer intervention')
    throw error
  } finally {
    if (!activated) await remote.website('discard', transaction).catch(() => {})
  }
  return summary
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const env = process.env
  let phase = 'validating publisher configuration'
  const temp = await mkdtemp(join(tmpdir(), 'bilimusic-publish-'))
  try {
    if (!['true', 'false'].includes(env.DRY_RUN)) throw new Error('Invalid dry run option')
    const dryRun = env.DRY_RUN === 'true'
    const input = env.REVOKE?.trim()
    const match = /^([a-z][a-z0-9-]{0,47}\.[a-z][a-z0-9-]{0,47})@((?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2})$/u.exec(input ?? '')
    if (input && !match) throw new Error('Invalid revocation request')
    const revoke = match && {id: match[1], version: match[2]}
    const summary = await runPublication({
      dryRun, revoke, mode: env.PUBLISH_MODE === 'renew' ? 'renew' : 'build',
      source: fileURLToPath(new URL('../../plugins/', import.meta.url)), output: join(temp, 'candidate'),
      remote: await transport(env, temp),
      phase: value => { phase = value; console.log(value) }
    })
    const json = JSON.stringify(summary, null, 2) + '\n'
    if (env.PUBLISH_SUMMARY) await writeFile(env.PUBLISH_SUMMARY, json, {flag: 'wx'})
    console.log(json)
  } catch (error) {
    const reason = /^(?:Missing environment setting [A-Z_0-9]+|Website SSH (?:check|stage|activate|rollback|discard) failed|Public (?:website|Gitee) snapshot verification failed|Gitee [A-Za-z -]+ failed|Candidate did not advance the active revision and signing window|Publication failed and rollback needs maintainer intervention)$/u
    const detail = reason.test(error?.message) ? ` (${error.message})` : ''
    console.error(`Plugin catalog publisher failed while ${phase}${detail}.`)
    process.exitCode = 1
  } finally {
    await rm(temp, {recursive: true, force: true})
  }
}
