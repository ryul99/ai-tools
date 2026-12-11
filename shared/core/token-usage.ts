// Token counters for side-model calls, shown in the plugins' status output.
// Keep this file free of imports.

export interface TokenUsage {
  input: number
  cacheRead: number
  cacheWrite: number
}

export function emptyTokenUsage(): TokenUsage {
  return { input: 0, cacheRead: 0, cacheWrite: 0 }
}

/** Adds `usage` into `total`; missing counts add nothing. */
export function addTokenUsage(total: TokenUsage, usage: Partial<TokenUsage> | undefined): void {
  total.input += usage?.input ?? 0
  total.cacheRead += usage?.cacheRead ?? 0
  total.cacheWrite += usage?.cacheWrite ?? 0
}

export function formatTokenUsage(usage: TokenUsage): string {
  return `${usage.input} input, ${usage.cacheRead} cache read, ${usage.cacheWrite} cache write`
}
