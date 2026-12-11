# You should know

Reviews the current session, including tool results, and shows a short note
above the editor about something important the human may have missed. On by
default. The side model cannot execute tools or change the main conversation.

## Commands

- `/you-should-know on|off|status` — toggle checks or inspect model, effort,
  check outcomes, and cache token counts
- `/you-should-know more|fill|dismiss` — the same actions as the widget buttons

## Buttons

- `[ Open ]` — expand the explanation
- `[ Fill ]` — quote the note into an empty prompt box; record it as useful
- `[ Dismiss ]` — close the note and mark the topic as already known

Nothing is sent automatically, and an existing draft is never overwritten.
Mouse clicks require Pi's fullscreen mode; otherwise, use the commands above.

## Config

- `YSN_PI_MODEL` — optional `provider/model-id` (default: the main model).
  The same provider and model inherit the main effort and thinking budgets;
  any different model uses `low` effort and its own default budgets.
- `YSN_PI_INTERVAL_SECONDS` — minimum time between checks (default: `60`)
- `YSN_PI_MIN_TURNS` — minimum new completed agent turns (default: `5`)

Both time and turn requirements must be met. Checks pause while a note is
visible or another check is running. Interval and turn values must be positive
integers; a turn is an assistant response and its tool results.

## History and usage

Recent notes and feedback are shared across sessions in the same working
directory to reduce repetition. Up to 50 notes from the last 30 days are kept
under `~/.pi/agent/you-should-know/` (or the configured Pi agent directory).
The history stores notes and feedback, not a copy of the conversation.

Checks consume model usage and preserve the existing context prefix for
prompt caching where possible; cache hits are not guaranteed. A provider
override sends the observed context, including project instructions and tool
results, to that provider.
