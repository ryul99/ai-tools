# AI Tools

Plugins for Codex, Claude Code, and Pi. Most code and docs are written by AI
agents under human direction.

## Plugins

| Plugin | Codex | Claude Code | Pi | Purpose |
| --- | --- | --- | --- | --- |
| [auto-mode](plugins/auto-mode/README.md) | No | No | Yes | Review tool calls and block risky actions. |
| okf-wiki | Yes | Yes | Yes | Manage Open Knowledge Format wikis with the `okf` CLI. |
| [okf-wiki-handoff](plugins/okf-wiki-handoff/README.md) | Yes | Yes | Yes | Keep session notes across context compaction. |
| english-lecturer | Yes | Yes | Yes | Correct English prompts and give brief feedback. |
| english-lecturer-mod | No | Mod | No | Experimental alternative to english-lecturer. |
| [okf-wiki-handoff-mod](plugins/okf-wiki-handoff-mod/README.md) | No | Mod | No | Resume Claude Code work in fresh contexts from session notes. |
| [agent-intercom](plugins/agent-intercom/README.md) | Yes | Yes | Yes | Notify agents of messages from other local sessions. |
| [tips-korean](plugins/tips-korean/README.md) | Yes | Yes | Yes | Write natural Korean. |
| [tips-engineering](plugins/tips-engineering/README.md) | Yes | Yes | Yes | Guide GitHub searches and UI design. |
| [you-should-know](plugins/you-should-know/README.md) | No | No | Yes | Show useful observations above the editor. |

## Installation

### Codex

```sh
codex plugin marketplace add ryul99/ai-tools
codex plugin add <plugin>@ryul99-ai-tools
```

Install `okf-wiki` alongside `okf-wiki-handoff`. For hook plugins, open
`/hooks` and trust the plugin's hook definition.

### Claude Code

```sh
claude plugin marketplace add ryul99/ai-tools
claude plugin install <plugin>@ryul99-ai-tools
```

Choose either the standard or mod version of each plugin. Both handoff
versions install `okf-wiki` as a dependency.

### Pi

Requires Pi 1.6.0 or newer:

```sh
pi install git:github.com/ryul99/ai-tools
```

From a checkout, use `pi install .` or `pi -e .` for one run. All extensions
and skills are enabled by default; choose which to use with `pi config`.

### Requirements

The `english-lecturer` and `okf-wiki-handoff` hook scripts require Node.js
22.18 or newer.

Wiki and handoff plugins require a stable `okf` CLI version 0.4.0 or newer.
Install the tested release:

```sh
uv tool install git+https://github.com/ryul99/okf-wiki.git@v0.4.0
okf --version
```

Codex and Claude Code handoff plugins install this release if the CLI is
missing; Pi does not. An outdated or unrecognized version disables handoff
operations until you replace it:

```sh
uv tool install --force git+https://github.com/ryul99/okf-wiki.git@v0.4.0
okf --version
```

Upgrade the plugins and CLI together: 0.4 replaces the command and JSON
interfaces. Restart the host or reload Pi after upgrading.

## Usage

For wiki tasks, work inside the wiki, name its root in your request, or set
`OKF_ROOT=/path/to/wiki`.

`english-lecturer` reviews each prompt without changing what the agent
receives. Model overrides:

| Variable | Default |
| --- | --- |
| `ENGLISH_LECTURER_CLAUDE_MODEL` | `haiku` |
| `ENGLISH_LECTURER_CODEX_MODEL` | Codex's default model |
| `ENGLISH_LECTURER_PI_MODEL` | Active Pi model; overrides use `provider/model-id` |
