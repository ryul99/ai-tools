# You should know

[Install for Pi](../../README.md#pi) to see suggestions above the editor
based on your session and tool results. Checks are on by default.

## Controls

| Command | Action |
| --- | --- |
| `/you-should-know on|off` | Toggle checks. |
| `/you-should-know status` | Check the model, results, and token usage. |
| `/you-should-know more` | Open the full note. |
| `/you-should-know fill` | Quote the open note in an empty prompt and mark it useful. |
| `/you-should-know dismiss` | Close the note and mark the topic as known. |

In fullscreen mode, you can also click **Open**, **Fill**, or **Dismiss**.
Fill never overwrites a draft or sends the prompt.

## Configuration

| Variable | Purpose | Default |
| --- | --- | --- |
| `YSN_PI_MODEL` | Review model as `provider/model-id` | Main model |
| `YSN_PI_INTERVAL_SECONDS` | Minimum seconds between checks | `60` |
| `YSN_PI_MIN_TURNS` | Minimum new completed agent turns | `5` |

Use positive integers. Checks run only after both minimums are met.

## Privacy and usage

Checks use model tokens. If you choose another provider, it receives session
context, including project instructions and tool results.

Sessions in the same working directory share up to 50 notes from the last
30 days. Pi saves notes and feedback, not conversations, under
`~/.pi/agent/you-should-know/` by default.
