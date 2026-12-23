# Auto Mode

[Install for Pi](../../README.md#pi) to review tool calls before they run.
Auto Mode is on by default. It can block risky actions, but it is not a sandbox.

- `/auto-mode on|off`: toggle review for this session.
- `/auto-mode status`: check decisions, errors, and token usage.
- `/auto-mode blocked`: approve a blocked action once on retry. You cannot
  override critical-risk blocks or `rules.deny`.

## Configuration

Optional: create `~/.pi/agent/auto-mode.json`. Changes apply automatically.

- `model`: reviewer in `provider/model-id` format. Defaults to the session
  model. `AUTO_MODE_PI_MODEL` takes precedence.
- `effort`: `off`, `minimal`, `low`, `medium` (default), `high`, `xhigh`, or `max`.
- `rules`: lists of `tool` or `tool(pattern)` entries. `*` matches any text.
  The first match wins: `deny`, then `ask`, then `allow`.
- `environment`, `allow`, `soft_deny`, `hard_deny`: lists of plain-English
  instructions that supplement the [Guardian policy](prompts/guardian/policy.md).
  Use `rules.deny` for blocks that users cannot override.

The reviewer sees the working directory, platform, project instructions,
conversation text, tool calls, and text results, including read-only lookups.
During a session, the reviewer can also see results from calls inside
codemode scripts. Long entries may be shortened. Tool output can help
verify facts, but it cannot grant permission.

[Guardian source and license](prompts/guardian/NOTICE)
