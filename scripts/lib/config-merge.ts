function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// defineProperty, never `target[key] = value`: a JSON-sourced `__proto__` key must become a real own property, not hit Object.prototype's accessor.
// `__proto__` is kept non-enumerable so Object.assign/spread cannot repoint a target's prototype; callers copy via getOwnPropertyNames, never spread/Object.keys.
function setOwn(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: key !== '__proto__', writable: true, configurable: true })
}

export function deepMerge(base: unknown, overlay: unknown): unknown {
  if (!isPlainObject(overlay)) return overlay
  const baseObj = isPlainObject(base) ? base : {}
  const result: Record<string, unknown> = {}
  for (const key of Object.getOwnPropertyNames(baseObj)) {
    setOwn(result, key, baseObj[key])
  }
  for (const key of Object.keys(overlay)) {
    // hasOwn gate: a bare `baseObj['__proto__']` with no own key reads Object.prototype, and the recursion would merge its builtins in.
    const baseValue = Object.hasOwn(baseObj, key) ? baseObj[key] : undefined
    setOwn(result, key, deepMerge(baseValue, overlay[key]))
  }
  return result
}

export function mergeConfigLayers(layers: object[]): object {
  return layers.reduce<object>((acc, layer) => deepMerge(acc, layer) as object, {})
}

const PROFILE_PATH_PREFIXES = ['~/.claude/', '$HOME/.claude/']

export function normalizeProfilePaths(cfg: object, profileDir: string): object {
  return normalizeValue(cfg, profileDir) as object
}

function normalizeValue(value: unknown, profileDir: string): unknown {
  if (typeof value === 'string') {
    for (const prefix of PROFILE_PATH_PREFIXES) {
      if (value.startsWith(prefix)) return `${profileDir}/${value.slice(prefix.length)}`
    }
    return value
  }
  if (Array.isArray(value)) return value.map((item) => normalizeValue(item, profileDir))
  if (isPlainObject(value)) {
    const result: Record<string, unknown> = {}
    for (const key of Object.getOwnPropertyNames(value)) setOwn(result, key, normalizeValue(value[key], profileDir))
    return result
  }
  return value
}
