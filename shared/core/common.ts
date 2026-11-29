// Dependency-free helpers shared by the plugins. Keep this file free of imports:
// plain TypeScript only, so it can also run in hosts that cannot resolve packages.

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Flattens the text of a Pi message `content` value: a plain string, or an
 * array of blocks where text blocks contribute their text and image blocks
 * become `[image]`. Anything else contributes nothing.
 */
export function messageText(content: unknown): string {
  if (typeof content === 'string') {
    return content
  }
  if (!Array.isArray(content)) {
    return ''
  }

  return content
    .map(block => {
      if (typeof block === 'string') {
        return block
      }
      if (!isRecord(block)) {
        return ''
      }
      if (block.type === 'text') {
        return typeof block.text === 'string' ? block.text : ''
      }
      return block.type === 'image' ? '[image]' : ''
    })
    .filter(part => part !== '')
    .join('\n')
}
