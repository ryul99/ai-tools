# Auto Mode

Reviews Pi tool calls before they run. Routine actions proceed without
prompts; a second model reviews the rest against a written policy. Enabled
by default.

## Review order

1. Check `rules.deny`, `rules.ask`, then `rules.allow`; the first match wins.
2. Allow one-time approvals, recognized read-only actions, and `write`/`edit`
   within the working directory. Protected paths such as `.git` and `.env`
   still need review; symlinks are resolved first.
3. Screen remaining actions with the reviewer, then review flagged actions
   in depth.

After 3 consecutive reviewer blocks or 20 in a session, automatic review
pauses and asks you to decide. Approval resumes it.

This is a best-effort guardrail, not a sandbox.

## Commands

- `/auto-mode on|off`: toggle review for this session.
- `/auto-mode status`: show the model, blocks, and review counts.
- `/auto-mode blocked`: approve a recently blocked action once.

## Reviewer context and caching

The reviewer sees user messages and tool calls, not tool results or agent
explanations. Pending and past calls share the same format through the tool
arguments so consecutive reviews can reuse that prefix. When history exceeds
48,000 characters, Auto Mode drops older entries in batches, keeping the first
user message and the latest entry. A batch stops before a user instruction
that still fits.

`/auto-mode status` reports reviewer tokens, not request counts. New arguments
and instructions count as input even when the earlier prefix was cached.

## Configuration

Create `~/.pi/agent/auto-mode.json`; changes reload automatically.

- `model`: `provider/model-id`; defaults to the session model.
  `AUTO_MODE_PI_MODEL` overrides it.
- `effort`: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`;
  defaults to `low`.
- `rules`: `deny`, `ask`, and `allow` lists of `tool` or `tool(pattern)`
  strings. `*` matches any text.
- `soft_deny`, `allow`, `environment`: plain-English policy lists. Custom
  lists replace defaults; include `"$defaults"` to retain them.
- `hard_deny`: reviewer rules that block even user-requested actions; empty
  by default. Write deny policies as `label: rule` strings.
