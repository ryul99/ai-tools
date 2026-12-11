# You should know

Shows useful observations above Pi's editor based on the session and tool
results. Enabled by default. The review model cannot run tools or change the
conversation.

## Controls

- `/you-should-know on|off`: toggle checks.
- `/you-should-know status`: show the model, effort, results, and token usage.

| Button | Command | Action |
| --- | --- | --- |
| Open | `/you-should-know more` | Expand the note. |
| Fill | `/you-should-know fill` | Quote an opened note into an empty prompt; mark it useful. |
| Dismiss | `/you-should-know dismiss` | Close the note; mark the topic as known. |

Nothing is sent automatically, and drafts are never overwritten. Mouse clicks
require Pi's fullscreen mode; commands work without it.

## Configuration

| Variable | Purpose | Default |
| --- | --- | --- |
| `YSN_PI_MODEL` | Review model as `provider/model-id` | Main model |
| `YSN_PI_INTERVAL_SECONDS` | Minimum seconds between checks | `60` |
| `YSN_PI_MIN_TURNS` | Minimum new completed agent turns | `5` |

Time and turn settings must be positive integers; both thresholds must be
met. A turn is an assistant response and its tool results. Checks pause while
a note is visible or another check is running.

The same provider and model inherit the main model's effort and thinking
budgets; a different model uses `low` effort and its default budgets.

## Data and model usage

Sessions in the same working directory share up to 50 notes from the last
30 days to reduce repetition. History lives under
`~/.pi/agent/you-should-know/`, or the configured Pi agent directory, and
stores notes and feedback, not conversations.

Checks consume model usage; prompt-cache hits are not guaranteed. Choosing
another provider sends the observed context, including project instructions
and tool results, to that provider.
