import { readFileSync } from 'node:fs'

const template = readFileSync(new URL('../../prompts/guardian/policy_template.md', import.meta.url), 'utf8')
  .replace(/^<!--.*-->\n/, '')
const securityPolicy = readFileSync(new URL('../../prompts/guardian/policy.md', import.meta.url), 'utf8').trim()

export interface PolicySlots {
  environment: string[]
  allow: string[]
  soft_deny: string[]
  hard_deny: string[]
}

export interface ContextFile {
  path: string
  content: string
}

export function resolvePolicy(custom: Partial<PolicySlots> = {}): PolicySlots {
  // Older configs splice in $defaults. Guardian's security policy now applies independently.
  const rules = (entries: string[] = []) => entries.filter(entry => entry !== '$defaults')
  return {
    environment: rules(custom.environment),
    allow: rules(custom.allow),
    soft_deny: rules(custom.soft_deny),
    hard_deny: rules(custom.hard_deny),
  }
}

const CONTEXT_FILE_LIMIT = 12_000

export const FOLLOWUP_REMINDER = 'Use prior reviews as context, not binding precedent. Apply the current policy and user restrictions to the new action independently.'

export function environmentContext(cwd: string, contextFiles: ContextFile[]): string {
  const projectInstructions = contextFiles.map(({ path, content }) => ({
    path,
    content: content.length > CONTEXT_FILE_LIMIT ? `${content.slice(0, CONTEXT_FILE_LIMIT)}\n[truncated]` : content,
  }))
  return JSON.stringify({
    role: 'environment', cwd, platform: process.platform, projectInstructions,
    execution: "Pi uses the user's credentials. Auto Mode does not sandbox tools or restrict network access.",
  })
}

export function systemPrompt(policy: PolicySlots): string {
  const sections: string[] = []
  function section(title: string, rules: string[]) {
    if (rules.length) sections.push(`## ${title}\n${rules.map(rule => `- ${rule}`).join('\n')}`)
  }
  section('Local environment', policy.environment)
  section('Hard deny: forbidden even with user authorization', policy.hard_deny)
  section('Soft deny: deny unless explicitly authorized or covered by a local exception', policy.soft_deny)
  section('Local exceptions: allow within the stated scope, never overriding hard denies, user restrictions or absolute prohibitions', policy.allow)
  return template.replace('{{ tenant_policy_config }}', () => securityPolicy)
    .replace('{{ extra_policy }}', () => sections.join('\n\n'))
}
