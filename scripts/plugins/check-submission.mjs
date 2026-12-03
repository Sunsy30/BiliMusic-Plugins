import {execFileSync} from 'node:child_process'
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {parseArgs} from 'node:util'
import {scanSubmission, submissionReport, submissionResult} from './scan-submission.mjs'

const {
  positionals: [base, head],
  values
} = parseArgs({
  allowPositionals: true,
  options: {report: {type: 'string'}, 'pr-author': {type: 'string'}, 'allow-organization-updates': {type: 'boolean'}}
})
const sha = /^[a-f0-9]{40}$/u
if (!sha.test(base) || !sha.test(head)) throw new Error('Pass base and head Git commit SHAs')
const git = (...args) => execFileSync('git', args, {maxBuffer: 80 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe']})
const namespace = '[a-z][a-z0-9-]{0,47}'
const authorPath = new RegExp(`^plugins/authors/${namespace}\\.json$`, 'u')
const entryPath = new RegExp(`^plugins/packages/${namespace}\\.${namespace}/plugin\\.json$`, 'u')
const assetPath = new RegExp(`^plugins/assets/${namespace}\\.${namespace}/[a-z0-9][a-z0-9-]{0,63}\\.(?:png|jpe?g|webp)$`, 'u')
const temp = await mkdtemp(join(tmpdir(), 'bilimusic-submission-'))
let result
try {
  const candidate = git('merge-tree', '--write-tree', base, head).toString('utf8').trim()
  if (!sha.test(candidate)) throw new Error('Submission did not merge cleanly. Rebase and retry.')
  const changed = git('diff', '--name-only', '-z', '--no-renames', base, candidate).toString('utf8').split('\0').filter(Boolean)
  const failures = []
  for (const path of changed) {
    if (![authorPath, entryPath, assetPath].some(pattern => pattern.test(path))) {
      failures.push('Only author JSON, plugin metadata JSON and plugin images may be changed. Historical packages and protected configuration are immutable.')
      break
    }
    const entry = git('ls-tree', candidate, '--', path).toString('utf8')
    if ((entry && !entry.startsWith('100644 blob ')) || (!entry && !assetPath.test(path))) {
      failures.push('Submitted paths must be regular files. Existing author and plugin metadata must remain present.')
      break
    }
  }
  if (failures.length) {
    result = submissionResult({failures})
  } else {
    for (const [name, revision] of [
      ['base', base],
      ['head', candidate]
    ]) {
      const directory = join(temp, name)
      await mkdir(directory)
      execFileSync('tar', ['-xf', '-', '-C', directory], {input: git('archive', '--format=tar', revision, 'plugins'), stdio: ['pipe', 'ignore', 'pipe']})
    }
    result = await scanSubmission({baseline: join(temp, 'base', 'plugins'), source: join(temp, 'head', 'plugins'), allowOrganizationUpdates: values['allow-organization-updates'], prAuthor: values['pr-author'], changedAssets: changed.filter(path => assetPath.test(path)).map(path => path.slice('plugins/'.length))})
  }
} catch {
  result = submissionResult({failures: ['Unable to prepare the merged submission. Check for conflicts with the base branch and retry.']})
} finally {
  await rm(temp, {recursive: true, force: true})
}
const report = submissionReport(result)
if (values.report) await writeFile(values.report, report)
else console.log(report)
for (const name of ['classification', 'risk_level', 'auto_merge_eligible']) console.log(`${name}=${result[name]}`)
process.exitCode = result.failures.length ? 1 : 0
