import {spawn} from 'node:child_process'
import {resolve} from 'node:path'
import {fileURLToPath} from 'node:url'

const worker = fileURLToPath(new URL('./lib/sandbox-worker.mjs', import.meta.url))

export async function sandboxSmoke({manifest, files}) {
  if (manifest.entry === null) return {status: 'skipped'}
  const failed = reason => ({status: 'failed', reason})
  const args = ['--max-old-space-size=128', '--permission', '--experimental-vm-modules', '--no-warnings']
  let command
  let commandArgs
  if (process.platform === 'linux') {
    const node = '/sandbox/node'
    const script = '/sandbox/worker.mjs'
    const hosted = process.env.GITHUB_ACTIONS === 'true'
    // The hosted runner can create the mount and network namespaces as root,
    // then setpriv removes its IDs, groups and capabilities before Node starts.
    const namespaces = hosted
      ? ['--unshare-ipc', '--unshare-pid', '--unshare-net', '--unshare-uts',
        '--cap-drop', 'ALL', '--cap-add', 'CAP_SETUID', '--cap-add', 'CAP_SETGID', '--cap-add', 'CAP_SETPCAP']
      : ['--unshare-all', '--unshare-user', '--disable-userns', '--cap-drop', 'ALL']
    const launcher = hosted
      ? ['/usr/bin/setpriv', '--reuid=65534', '--regid=65534', '--clear-groups',
        '--bounding-set=-all', '--inh-caps=-all', '--ambient-caps=-all', '--no-new-privs', '--']
      : ['--uid', '65534', '--gid', '65534']
    const proc = hosted ? ['--proc', '/proc', '--remount-ro', '/proc'] : []
    const isolate = [...namespaces, '--die-with-parent', '--new-session', '--dir', '/sandbox', '--dev', '/dev', ...proc,
      '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
      '--ro-bind', process.execPath, node, '--ro-bind', worker, script, '--chdir', '/sandbox',
      ...launcher, node, ...args, '--allow-fs-read=' + script, script]
    command = hosted ? '/usr/bin/sudo' : '/usr/bin/bwrap'
    commandArgs = hosted ? ['-n', '/usr/bin/bwrap', ...isolate] : isolate
  } else if (process.platform === 'darwin') {
    const profile = '(version 1)(allow default)(deny network*)(deny file-write*)(deny process-fork)'
    command = '/usr/bin/sandbox-exec'
    commandArgs = ['-p', profile, process.execPath, ...args, '--allow-fs-read=' + worker, worker]
  } else {
    return failed('OS isolation unavailable')
  }
  let sources
  try {
    const decode = new TextDecoder('utf-8', {fatal: true})
    sources = Object.fromEntries([...files].filter(([path]) => /\.[cm]?js$/iu.test(path)).map(([path, bytes]) => [path, decode.decode(bytes)]))
  } catch {
    return failed('Invalid JavaScript encoding')
  }
  const {METHODS} = await import('./lib/contract.mjs')
  return new Promise(resolveResult => {
    let child
    // Never pass the runner's environment, working directory, or GitHub file commands.
    try {
      child = spawn(command, commandArgs, {cwd: '/', env: {PATH: '/usr/bin:/bin', LANG: 'C'}, stdio: ['pipe', 'pipe', 'pipe']})
    } catch {
      return resolveResult(failed('Unable to start isolated worker'))
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      resolveResult(failed('Worker exceeded the 5-second deadline'))
    }, 5000)
    let output = ''
    let startup = ''
    child.stderr.setEncoding('utf8').on('data', data => {
      if (startup.length < 2048) startup += data.slice(0, 2048)
    })
    child.stdout.setEncoding('utf8').on('data', data => {
      output += data
      if (output.length > 64) child.kill('SIGKILL')
    })
    child.stdin.on('error', () => {})
    child.on('error', () => {
      clearTimeout(timer)
      resolveResult(failed('Unable to start isolated worker'))
    })
    child.on('close', (status, signal) => {
      clearTimeout(timer)
      const reasons = {
        timeout: 'VM execution exceeded 1500 ms',
        forbidden: 'Unavailable host global, module or SDK permission',
        activation: 'Entry did not export activate or activation did not settle',
        error: 'Plugin failed during load or activation'
      }
      const result = output.trim()
      if (status === 0 && result === 'passed') resolveResult({status: 'passed'})
      else if (startup.startsWith('bwrap:') && /namespace|uid|gid/iu.test(startup)) resolveResult(failed('OS namespace setup failed'))
      else if (startup.startsWith('bwrap:')) {
        const operation = /execvp/iu.test(startup) ? 'launching Node' :
          /mount|pivot_root/iu.test(startup) ? 'mounting the sandbox filesystem' :
          /newroot|oldroot|chdir|symlink|mkdir|source path|create file/iu.test(startup) ? 'creating the sandbox filesystem' :
          /capset|prctl|capability/iu.test(startup) ? 'dropping capabilities' :
          /unknown option/iu.test(startup) ? 'checking the bubblewrap version' : 'initializing the OS sandbox'
        resolveResult(failed(`OS sandbox failed while ${operation}`))
      }
      else if (startup.startsWith('setpriv:')) {
        const operation = /bounding set/iu.test(startup) ? 'capability bounding set' :
          /groups|gid/iu.test(startup) ? 'group isolation' :
          /uid/iu.test(startup) ? 'user isolation' :
          /capabilit/iu.test(startup) ? 'capability isolation' : 'process setup'
        resolveResult(failed(`Unable to drop sandbox privileges during ${operation}`))
      }
      else if (startup.includes('ERR_ACCESS_DENIED')) resolveResult(failed('Node worker permission setup failed'))
      else resolveResult(failed(reasons[result] ?? (signal ? 'Worker terminated or exceeded its memory limit' : 'Isolated worker could not complete')))
    })
    const declared = new Set(manifest.permissions.map(permission => permission.name))
    child.stdin.end(JSON.stringify({entry: manifest.entry, sources, methods: Object.fromEntries(Object.entries(METHODS).map(([name, {permission}]) => [name, !permission || declared.has(permission)]))}))
  })
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const {readFile} = await import('node:fs/promises')
  const {readPluginArchive} = await import('./lib/archive.mjs')
  try {
    const result = await sandboxSmoke(readPluginArchive(await readFile(process.argv[2])))
    console.log(JSON.stringify(result))
    process.exitCode = result.status === 'failed' ? 1 : 0
  } catch {
    console.log(JSON.stringify({status: 'failed', reason: 'Invalid plugin archive'}))
    process.exitCode = 1
  }
}
