import {posix} from 'node:path'
import {createContext, runInContext, SourceTextModule} from 'node:vm'

const timeout = 1500
let phase = 'error'
const chunks = []
for await (const chunk of process.stdin) chunks.push(chunk)
try {
  const {entry, sources, methods} = JSON.parse(Buffer.concat(chunks))
  const context = createContext(Object.create(null), {
    codeGeneration: {strings: false, wasm: false},
    microtaskMode: 'afterEvaluate'
  })
  const run = source => runInContext(source, context, {timeout})
  // Everything visible to the guest, including its mock functions and errors,
  // is created in its own realm. No host closures or promises cross into it.
  const start = run(`(() => {
    let denied = false
    let outcome = 'activation'
    const unavailable = () => { denied = true; throw new ReferenceError('Unavailable capability') }
    const sdk = Object.create(null)
    for (const [name, allowed] of Object.entries(${JSON.stringify(methods)})) {
      const [namespace, method] = name.split('.')
      sdk[namespace] ??= Object.create(null)
      sdk[namespace][method] = allowed ? () => undefined : unavailable
    }
    for (const namespace of Object.values(sdk)) Object.freeze(namespace)
    sdk.on = () => () => {}
    Object.freeze(sdk)
    for (const key of ['process', 'require', '__TAURI__', '__TAURI_INTERNALS__', 'Deno', 'Bun', 'fetch',
      'XMLHttpRequest', 'WebSocket', 'EventSource', 'navigator']) {
      Object.defineProperty(globalThis, key, {get: unavailable})
    }
    Object.defineProperty(globalThis, '__smokeResult', {value: () => denied ? 'forbidden' : outcome})
    return activate => {
      if (typeof activate !== 'function') return
      Promise.resolve(activate(sdk)).then(() => { outcome = 'passed' }, () => { outcome = 'error' })
    }
  })()`)
  const modules = new Map()
  function load(path) {
    if (!Object.hasOwn(sources, path)) throw new Error('Unavailable module')
    if (!modules.has(path)) modules.set(path, new SourceTextModule(sources[path], {context, identifier: path}))
    return modules.get(path)
  }
  const main = load(entry)
  phase = 'forbidden'
  await main.link((name, from) => {
    if (!/^\.\.?\//u.test(name)) throw new Error('Unavailable module')
    return load(posix.normalize(posix.join(posix.dirname(from.identifier), name)))
  })
  phase = 'error'
  // Attach host Promise handlers, then drain the isolated microtask queue.
  const evaluation = main.evaluate({timeout})
  run('void 0')
  await evaluation
  context.__smokeStart = start
  context.__smokeActivate = main.namespace.activate
  try {
    run('__smokeStart(__smokeActivate)')
  } catch (error) {
    if (run('__smokeResult()') === 'forbidden') phase = 'forbidden'
    throw error
  }
  phase = run('__smokeResult()')
} catch (error) {
  if (error?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') phase = 'timeout'
  else if (error?.name === 'ReferenceError') phase = 'forbidden'
}
process.stdout.write(phase)
