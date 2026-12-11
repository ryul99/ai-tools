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

export interface ResolvedModel<T> {
  model: T | undefined
  /** Set when the environment names a model, whether or not it was found. */
  configured?: { spec: string }
}

/** Uses the `provider/model-id` in `envName` when it is set, otherwise the session model. */
export function resolveModel<T>(ctx: { model: T | undefined, modelRegistry: { find(provider: string, modelId: string): T | undefined } }, envName: string): ResolvedModel<T> {
  const spec = envOverride(envName)
  if (spec === undefined) {
    return { model: ctx.model }
  }

  return { model: findModelBySpec(ctx.modelRegistry, spec), configured: { spec } }
}

export function modelStatusLine(label: string, envName: string, resolved: ResolvedModel<{ provider: string, id: string }>, effort: string): string {
  const { model, configured } = resolved
  if (model) {
    return `${label}: ${model.provider}/${model.id} (${configured ? envName : 'session model'}) (effort: ${effort})`
  }

  return configured ? `${label}: unavailable (${envName}=${configured.spec} not found)` : `${label}: unavailable`
}
