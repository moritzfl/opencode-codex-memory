# OpenCode Codex Memory

[![Latest npm version](https://img.shields.io/npm/v/opencode-codex-memory?logo=npm&label=latest)](https://www.npmjs.com/package/opencode-codex-memory)
[![npm downloads](https://img.shields.io/npm/dt/opencode-codex-memory?logo=npm&label=downloads)](https://www.npmjs.com/package/opencode-codex-memory)
[![GitHub stars](https://img.shields.io/github/stars/moritzfl/opencode-codex-memory?style=flat&logo=github&label=stars)](https://github.com/moritzfl/opencode-codex-memory/stargazers)

OpenCode Codex Memory is a faithful TypeScript port of the memory system in
[OpenAI Codex](https://github.com/openai/codex), adapted to [OpenCode](https://opencode.ai).
It uses OpenCode’s configured models to extract project conventions and
decisions from past sessions, consolidate them into Markdown files,
and bring relevant context into new conversations.

The [Memory panel](./docs/usage.md#memory-panel) opens directly in OpenCode
Desktop 2.6+ and the terminal with `/memory-inspect`. It searches session
recaps, saves notes, and controls learning for each conversation.

The default setup requires [one plugin entry](#install) in OpenCode’s config.
No separate memory service, Codex subscription, or OpenAI account is required.

[![OpenCode Desktop with the Memory panel beside a chat, showing a saved note, a learned skill, and a session recap about CSV exports](./docs/screenshots/desktop-memory-panel.png)](./docs/usage.md#memory-panel)

## Install

Requires **OpenCode 2.4.4 or newer** for the server and terminal
(`opencode --version`). The Desktop Memory panel requires **OpenCode 2.6.0 or
newer**. To load the panel from a [remote server](./docs/usage.md#memory-panel),
use **2.6.6 or newer** on both ends. Source builds and standalone Bun hosts
require **Bun 1.4.0 or newer**. Add this entry to `plugins` in the global
`~/.config/opencode/opencode.jsonc` or `opencode.json` (under
`$XDG_CONFIG_HOME/opencode` if set). Existing settings and plugins stay as they are.
For upgrades from an older host, see [Upgrading to 1.0](./docs/troubleshooting.md#upgrading-to-10).

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [{ "package": "opencode-codex-memory@1.0.5" }],
}
```

OpenCode watches the config on save. Reloads with identical memory options share
one coordinated runtime. After changing `home` or other options, fully restart
OpenCode so every location drains before the new options apply. A drain or DB
close failure also requires a full restart; later setups fail closed rather
than starting a second runtime. Upgrading from a release without runtime-owner
coordination also requires one full restart; see
[Apply and verify changes](./docs/configuration.md#apply-and-verify-changes).
Background learning makes additional calls to the configured model providers.
The plugin stores memory in Markdown files and SQLite databases on the
OpenCode server that hosts the conversation.

**Memory V1 is the default; Memory V2 is opt-in.** Both run on the same OpenCode
host. See [Choose a memory version](./docs/memory-versions.md#which-version-do-i-need)
before comparing or switching.

## Try it

Open [**`/memory-inspect`**](./docs/usage.md#memory-panel) in Desktop 2.6+ or the
terminal, then choose **Library → New note**. Or ask the agent, **“Remember
that releases of this project use `make release`.”** The saved note is searchable
immediately. In a later conversation, ask **“Summarize last week's work in
this repo.”**

Automatic learning starts with eligible idle conversations (six hours of
inactivity by default). An empty library at first is normal. Check **Activity**
in the panel or ask the agent, **“Check memory status.”**

## Start here

| Task                                                  | Go to                                                                                                                                                                                                                  |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Browse memory, save a note, or pause learning         | [Memory panel](./docs/usage.md#memory-panel) · [Learning and recall controls](./docs/usage.md#pause-learning-or-recall)                                                                                                |
| Compare V1 and V2 or switch an existing store         | [Choose a memory version](./docs/memory-versions.md#which-version-do-i-need) · [Try V2 alongside V1](./docs/memory-versions.md#try-memory-v2-with-an-existing-memory-v1-store)                                         |
| Choose background models or adjust when learning runs | [Background models](./docs/configuration.md#choose-background-models) · [Frequency and retention](./docs/configuration.md#frequency-and-retention)                                                                     |
| Find, back up, move, or reset memory                  | [Storage and privacy](./docs/storage-and-privacy.md)                                                                                                                                                                   |
| Share with Codex CLI or import Claude Code memory     | [Codex sharing](./docs/integrations.md#sharing-memory-with-the-codex-cli) · [Claude Code import](./docs/integrations.md#importing-memory-from-claude-code)                                                             |
| Fix missing memory, retry, or update the plugin       | [Missing memory](./docs/troubleshooting.md#memory-has-not-appeared-yet) · [Retry a job](./docs/usage.md#check-activity-or-recover-from-a-failure) · [Update the plugin](./docs/troubleshooting.md#updating-the-plugin) |

## Learn more and contribute

- [How memory works](./docs/how-ai-memory-works.md) — the illustrated explanation
  of learning, recall, and forgetting.
- [Changelog](./CHANGELOG.md) — release history.
- [Contributing](./CONTRIBUTING.md) — development setup and the Codex parity policy.
- [Architecture](./ARCHITECTURE.md) — implementation map and host adaptations.
- [CI and agentic tooling](./.github/AUTOMATION.md) — workflows and Codex drift
  automation.

## License

Apache 2.0 — the same license as [OpenAI Codex](https://github.com/openai/codex),
whose memory system this project ports. See [`LICENSE`](./LICENSE) and
[`NOTICE`](./NOTICE). Not affiliated with the Codex project.
