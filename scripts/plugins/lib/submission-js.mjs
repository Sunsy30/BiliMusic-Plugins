import {parse} from 'acorn'
import {EVENTS, METHODS} from './contract.mjs'

const network = new Set(['fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'sendBeacon'])
const runtime = new Set(['process', 'require', 'child_process', 'Deno', 'Bun'])
const dynamic = new Set(['eval', 'Function', 'AsyncFunction', 'GeneratorFunction', 'AsyncGeneratorFunction'])
const sdkNames = new Set(Object.keys(METHODS).map(name => name.split('.')[0]))

function constant(node, depth = 0) {
  if (depth > 10 || !node) return undefined
  if (node.type === 'Literal') return node.value
  if (node.type === 'TemplateLiteral' && !node.expressions.length) return node.quasis[0].value.cooked
  if (node.type === 'BinaryExpression' && node.operator === '+') {
    const left = constant(node.left, depth + 1)
    const right = constant(node.right, depth + 1)
    if (typeof left === 'string' && typeof right === 'string') return left + right
  }
}

const property = node => node.computed ? constant(node.property ?? node.key) : (node.property ?? node.key)?.name ?? constant(node.key)

export function* walk(root, children) {
  const stack = [root]
  while (stack.length) {
    const node = stack.pop()
    yield node
    for (const child of children(node)) stack.push(child)
  }
}

function jsChildren(node) {
  return Object.values(node).flatMap(value => (Array.isArray(value) ? value.filter(entry => entry?.type) : value?.type ? [value] : []))
}

export function scanJs(source, declared, add, warn, methods, publicSource) {
  let tree
  try {
    tree = parse(source, {ecmaVersion: 'latest', sourceType: 'module'})
  } catch {
    add('Invalid JavaScript')
    return
  }
  const nodes = [...walk(tree, jsChildren)]
  const aliases = new Map()
  let changed = false
  function bind(pattern, paths) {
    if (pattern?.type === 'ObjectPattern') {
      for (const part of pattern.properties) {
        if (part.type === 'RestElement' && paths.size) warn('Unresolved SDK destructuring')
        else bind(part.value, descend(paths, property(part)))
      }
    }
    if (pattern?.type === 'AssignmentPattern') bind(pattern.left, paths)
    if (pattern?.type !== 'Identifier' || !paths.size) return
    if (!aliases.has(pattern.name)) aliases.set(pattern.name, new Set())
    for (const path of paths) {
      if (!aliases.get(pattern.name).has(path)) {
        aliases.get(pattern.name).add(path)
        changed = true
      }
    }
  }

  function descend(paths, key) {
    const next = new Set()
    for (const path of paths) {
      if (path === '' && sdkNames.has(key)) next.add(key)
      if (path === '' && key === 'on') next.add('on')
      if (sdkNames.has(path) && Object.hasOwn(METHODS, `${path}.${key}`)) next.add(`${path}.${key}`)
    }
    return next
  }

  function references(node, depth = 0) {
    if (!node || depth > 12) return new Set()
    if (node.type === 'Identifier') return aliases.get(node.name) ?? new Set()
    if (node.type === 'MemberExpression') {
      const roots = references(node.object, depth + 1)
      const key = property(node)
      if (roots.size && key === undefined) warn('Unresolved computed SDK access')
      if (key === 'bind' && [...roots].some(path => path.includes('.'))) return roots
      return descend(roots, key)
    }
    if (node.type === 'SequenceExpression') return references(node.expressions.at(-1), depth + 1)
    if (node.type === 'ChainExpression') return references(node.expression, depth + 1)
    if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression' && property(node.callee) === 'bind') {
      return references(node.callee, depth + 1)
    }
    return new Set()
  }

  bind({type: 'Identifier', name: 'sdk'}, new Set(['']))
  for (const node of nodes) {
    const activation = node.type === 'FunctionDeclaration' && node.id?.name === 'activate' ? node :
      node.type === 'VariableDeclarator' && node.id.name === 'activate' ? node.init : undefined
    bind(activation?.params?.[0], new Set(['']))
  }
  const bindings = nodes.filter(node => node.type === 'VariableDeclarator' || node.type === 'AssignmentExpression')
  for (let pass = 0; pass < 16; pass++) {
    changed = false
    for (const node of bindings) bind(node.id ?? node.left, references(node.init ?? node.right))
    if (!changed) break
  }
  if (changed) warn('Unresolved SDK alias chain')

  for (const node of nodes) {
    const name = node.type === 'Identifier' ? node.name : node.type === 'MemberExpression' ? property(node) : undefined
    if (network.has(name)) add('Direct network access')
    if (runtime.has(name)) add('Unauthorized runtime access')
    if (name === '__TAURI__' || name === '__TAURI_INTERNALS__') add('Direct Tauri access')
    if (dynamic.has(name)) add('Dynamic JavaScript execution')
    if (node.type === 'ImportExpression' && (node.source.type !== 'Literal' || typeof node.source.value !== 'string')) add('Dynamic import expression')
    if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression' && property(node.callee) === 'constructor') add('Dynamic constructor call')
    if (node.type === 'CallExpression' || node.type === 'NewExpression') {
      const called = node.callee.name ?? property(node.callee)
      if ((called === 'setTimeout' || called === 'setInterval') && typeof constant(node.arguments[0]) === 'string') add('String timer execution')
      const target = ['call', 'apply', 'bind'].includes(called) && node.callee.object ? node.callee.object : node.callee
      for (const method of references(target)) {
        if (method === 'on') {
          const event = constant(node.arguments[0])
          if (!Object.hasOwn(EVENTS, event)) warn('Unresolved SDK event')
          else if (EVENTS[event] && !declared.has(EVENTS[event])) add(`SDK event requires ${EVENTS[event]}`)
        } else if (Object.hasOwn(METHODS, method)) {
          methods.add(method)
          const {permission} = METHODS[method]
          if (permission && !declared.has(permission)) add(`SDK call requires ${permission}`)
        }
      }
    }
    // A method reference can escape through a callback or parameter, so check
    // its permission even when local call resolution is unavailable.
    if (node.type === 'MemberExpression' || node.type === 'VariableDeclarator') {
      for (const method of references(node.init ?? node)) {
        if (!Object.hasOwn(METHODS, method)) continue
        const {permission} = METHODS[method]
        if (permission && !declared.has(permission)) add(`SDK reference requires ${permission}`)
      }
    }
  }
  if ((source.match(/\\(?:x[0-9a-f]{2}|u(?:[0-9a-f]{4}|\{[0-9a-f]{1,6}\}))/giu)?.length ?? 0) >= 20 ||
      /\b_0x[\da-f]{3,}\b/iu.test(source) || /\b(?:atob|fromCharCode)\s*\([^\n]{200}/u.test(source)) {
    warn('Possible obfuscation: encoded literals or decoder pattern')
  }
  if ((publicSource ? /[^\n\r]{30000}/u : /[^\n\r]{4001}/u).test(source)) warn('Possible obfuscation: very long bundled lines')
}
