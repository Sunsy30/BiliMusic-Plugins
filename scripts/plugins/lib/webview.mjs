// Targets are syntax floors for a single page bundle. The host owns each
// platform's native runtime floor and supplies compatibility for shared APIs.
export const PLUGIN_VIEW_TARGETS = Object.freeze({
  macos: 'safari15',
  windows: 'chrome105',
  linux: 'safari15',
  ios: 'ios15',
  android: 'chrome91',
  car: 'chrome66',
  harmony: 'chrome114'
})

const versionPattern = /^[1-9]\d{0,8}(?:\.(?:0|[1-9]\d{0,8})){0,5}$/
const validVersion = value => typeof value === 'string' && value.trim() === value && versionPattern.test(value)

export function validMinimumWebView(requirements, platforms, permissions) {
  if (!requirements || typeof requirements !== 'object' || Array.isArray(requirements)) return false
  const entries = Object.entries(requirements)
  return entries.length > 0 && entries.every(([platform, version]) =>
    platforms.includes(platform) && validVersion(version)
    && permissions.some(request => request?.name === 'views.open' && (!request.platforms || request.platforms.includes(platform))))
}

export function meetsWebViewMinimum(actual, minimum) {
  if (minimum === undefined) return true
  if (!validVersion(actual) || !validVersion(minimum)) return false
  const found = actual.split('.').map(Number)
  const required = minimum.split('.').map(Number)
  for (let i = 0; i < Math.max(found.length, required.length); i++) {
    const delta = (found[i] ?? 0) - (required[i] ?? 0)
    if (delta !== 0) return delta > 0
  }
  return true
}
