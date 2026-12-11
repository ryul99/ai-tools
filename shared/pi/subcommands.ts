import type { ExtensionAPI, ExtensionCommandContext } from '@earendil-works/pi-coding-agent'

export type SubcommandHandler = (ctx: ExtensionCommandContext) => void | Promise<void>

export interface SubcommandOptions {
  description: string
  /** Completion and usage list the subcommands in key order. */
  handlers: Record<string, SubcommandHandler>
  /** Runs when no argument is given. Defaults to `status`. */
  fallback?: string
}

/**
 * Registers `/name <subcommand>`. Only the first word picks the handler and it
 * is matched case-insensitively; anything else shows a usage warning.
 */
export function registerSubcommands(pi: Pick<ExtensionAPI, 'registerCommand'>, name: string, options: SubcommandOptions): void {
  const names = Object.keys(options.handlers)
  const fallback = options.fallback ?? 'status'

  pi.registerCommand(name, {
    description: options.description,
    getArgumentCompletions: prefix => names
      .filter(item => item.startsWith(prefix.trim().toLowerCase()))
      .map(item => ({ value: item, label: item })),
    handler: async (args, ctx) => {
      const subcommand = args.trim().split(/\s+/)[0]?.toLowerCase() || fallback
      if (!Object.hasOwn(options.handlers, subcommand)) {
        ctx.ui.notify(`Usage: /${name} ${names.join('|')}`, 'warning')
        return
      }
      await options.handlers[subcommand](ctx)
    },
  })
}
