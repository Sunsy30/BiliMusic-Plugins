import {execFileSync} from 'node:child_process'
import {isDeepStrictEqual} from 'node:util'

const compare = /^[a-f0-9]{40}$/
const [base, head] = process.argv.slice(2)
if (!compare.test(base) || !compare.test(head)) throw new Error('Pass base and head Git commit SHAs')
const git = (...args) => execFileSync('git', args, {encoding: 'utf8', maxBuffer: 4 * 1024 * 1024})
const read = (revision, path) => JSON.parse(git('show', `${revision}:${path}`))
const changes = git('diff', '--name-status', '--no-renames', '-z', base, head, '--', 'plugins/packages/').split('\0')
for (let index = 0; index < changes.length - 1; index += 2) {
  const [status, path] = changes.slice(index, index + 2)
  const match = /^plugins\/packages\/[^/]+\/(plugin\.json|([\d.]+)\.(json|bmplugin))$/.exec(path)
  if (!match) throw new Error(`Unexpected publication file: ${path}`)
  if (match[1] === 'plugin.json') {
    if (status !== 'A' && status !== 'M') throw new Error(`Cannot remove existing plugin metadata: ${path}`)
    const next = read(head, path).releases
    const previous = status === 'A' ? [] : read(base, path).releases
    for (const entry of previous) {
      if (!next.some(candidate => isDeepStrictEqual(entry, candidate))) throw new Error(`Published release metadata changed: ${path} ${entry.version}`)
    }
    for (const entry of next.filter(entry => !previous.some(old => old.version === entry.version))) {
      if (entry.format !== 'bmplugin/1') throw new Error(`New versions require .bmplugin: ${path} ${entry.version}`)
    }
  } else {
    if (status !== 'A' || match[3] !== 'bmplugin') throw new Error(`Keep historical packages byte-for-byte; new versions require .bmplugin: ${path}`)
    const release = read(head, path.replace(/[^/]+$/, 'plugin.json')).releases.find(entry => entry.version === match[2])
    if (release?.format !== 'bmplugin/1') throw new Error(`Unlisted executable package: ${path}`)
  }
}
