# Auto Mode

Reviews Pi tool calls before execution. Enabled by default. This is a
best-effort guardrail, not a sandbox.

## Review order

1. Check `rules.deny`, `rules.ask`, then `rules.allow`; the first match wins.
2. Allow one-time approvals, recognized read-only actions, and `write`/`edit`
   inside the working directory. Protected paths such as `.git` and `.env`
   still need review; symlinks are resolved first.
3. For remaining calls, request one structured assessment of the action's
   intrinsic risk, user authorization, policy outcome, and rationale.

Auto Mode requires exactly one tool call, `submit_assessment`, and ignores
any accompanying text. Pi requests strict arguments where supported. Auto Mode
validates the call and its arguments locally without executing it. On OpenAI
Responses and Codex Responses, it requires a tool call and disables parallel
tool calls.

If the reviewer ends with `stop` or Pi identifies a transient API error, Auto
Mode retries up to twice (three attempts including the initial request).
All attempts share a 90-second timeout. A valid denial is never retried.
`/auto-mode status` counts one review per action and includes token usage from
all attempts, including failed ones.

The reviewer uses [OpenAI Codex Guardian's security policy](prompts/guardian/policy.md)
and a [template adapted for Pi](prompts/guardian/policy_template.md).
[Source and license](prompts/guardian/NOTICE). Pi does not give the reviewer
investigation tools or assume that the agent runs in a sandbox.

- Low and medium risk normally pass unless the policy denies the action.
- High risk requires narrow scope and at least medium authorization.
- The reviewer explains missing evidence in its rationale. Invalid reviews
  require confirmation. Without a UI, unconfirmed requests do not run.
- Critical risk and `rules.deny` cannot be approved from the blocked actions
  list. Other review denials, including those based on `hard_deny`, can be
  approved once. After 3 consecutive or 20 total overridable blocks, Auto Mode
  asks you to decide until you approve.

## Review context

The reviewer sees project instructions, user messages, prior tool calls and
one pending action. Tool results and assistant prose are excluded. Codemode's
own effects are reviewed separately from the resolved calls it makes through
`tools.*`. Schema discovery is not an invocation of the service being described.

Auto Mode keeps a separate, in-memory reviewer conversation. The first
review sends the working directory and project instructions, then a
transcript and a separate approval request in one multi-part user message.
Each transcript record is JSON. History stops before the pending call in a
batch, including when reviewing a child of that call. Only the pending action
is under review; its arguments are never clipped.

Follow-ups preserve the previous request prefix for prompt caching and append
only new evidence and the next approval request. A reminder treats past
decisions as context, not authorization. Valid assessments (including denials)
are replayed with their matching submission receipts, not any accompanying
prose. A receipt does not imply execution. No extra model turn is needed.
Failed or cancelled reviews do not advance the transcript cursor.

The reviewer rebuilds from the current branch on session or branch changes,
compaction, mode toggles, reviewer or policy changes, or a change to the
environment record. It also rebuilds when prior exchanges and new history
exceed 48,000 characters. A rebuild targets 32,000 characters to leave room
for follow-ups. It clips long historical arguments and drops old calls before
user instructions. Only the hard limit can displace whole user instructions.
Omissions are marked.

## Commands

- `/auto-mode on|off`: toggle review for this session.
- `/auto-mode status`: show the reviewer, decisions, failures, and token usage.
- `/auto-mode blocked`: approve a recently blocked action once on retry.

## Configuration

Create `~/.pi/agent/auto-mode.json`; changes reload automatically.

- `model`: `provider/model-id`; defaults to the session model.
  `AUTO_MODE_PI_MODEL` overrides it.
- `effort`: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`;
  defaults to `low`.
- `rules`: `deny`, `ask`, and `allow` lists of `tool` or `tool(pattern)`
  strings. `*` matches any text. These rules run before model review.
- `environment`, `allow`, `soft_deny`, `hard_deny`: plain-English lists for
  the reviewer. They supplement Guardian's policy rather than replacing it.
  Existing `"$defaults"` entries are accepted but no longer needed. The reviewer
  may clear a `soft_deny` based on a local `allow` exception or explicit
  authorization, but must deny violations of `hard_deny`, user restrictions,
  or absolute policy prohibitions. Use `rules.deny` for non-overridable rules.
