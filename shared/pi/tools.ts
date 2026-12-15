import type { ExtensionAPI, ToolDefinition } from '@earendil-works/pi-coding-agent'
import type { TSchema } from 'typebox'

export function registerTool<TParams extends TSchema, TDetails, TState>(
  pi: Pick<ExtensionAPI, 'registerTool'>,
  tool: ToolDefinition<TParams, TDetails, TState>,
): void {
  pi.registerTool({
    ...tool,
    constrainedSampling: tool.constrainedSampling ?? { type: 'json_schema', strict: 'prefer' },
  })
}
