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
    // Bubblewrap maps the caller's IDs inside the new user namespace and
    // drops all capabilities before executing the worker.
    command = '/usr/bin/bwrap'
    commandArgs = ['--unshare-all', '--unshare-user', '--disable-userns', '--cap-drop', 'ALL',
      '--die-with-parent', '--new-session', '--dir', '/sandbox', '--dev', '/dev', '--remount-ro', '/dev',
      '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
      '--ro-bind', process.execPath, node, '--ro-bind', worker, script, '--remount-ro', '/',
      '--chdir', '/sandbox', '--uid', '65534', '--gid', '65534',
      '/usr/bin/env', '-i', node, ...args, '--allow-fs-read=' + script, script]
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
      child = spawn(command, commandArgs, {cwd: '/', env: {}, stdio: ['pipe', 'pipe', 'pipe']})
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
