// Helpers for resolving `provider/model-id` overrides from the environment.

export function envOverride(name: string): string | undefined {
  const value = process.env[name]?.trim()

  return value === undefined || value === '' ? undefined : value
}

/** Looks up `provider/model-id`; returns undefined when the spec is malformed or unknown. */
export function findModelBySpec<T>(registry: { find(provider: string, modelId: string): T | undefined }, spec: string): T | undefined {
  const slash = spec.indexOf('/')
  if (slash <= 0) {
    return undefined
  }

  return registry.find(spec.slice(0, slash), spec.slice(slash + 1))
}
