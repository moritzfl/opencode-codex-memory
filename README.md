# OpenCode Codex Memory

[![Latest npm version](https://img.shields.io/npm/v/opencode-codex-memory?logo=npm&label=latest)](https://www.npmjs.com/package/opencode-codex-memory)
[![npm downloads](https://img.shields.io/npm/dt/opencode-codex-memory?logo=npm&label=downloads)](https://www.npmjs.com/package/opencode-codex-memory)
[![GitHub stars](https://img.shields.io/github/stars/moritzfl/opencode-codex-memory?style=flat&logo=github&label=stars)](https://github.com/moritzfl/opencode-codex-memory/stargazers)

Persistent memory for [OpenCode](https://opencode.ai). Your agent learns from
past sessions — your conventions, your projects, the decisions you made — and
brings useful context into new conversations automatically.

**No Codex subscription or OpenAI account required.** This plugin ports the
memory system from OpenAI's Codex and uses the models you already have in
OpenCode. Memory is stored locally as Markdown files and a small SQLite
database. Background learning makes additional calls through your configured
model providers; there is no separate memory service or MCP server.

## Install

The plugin works with its default settings; no extra memory configuration is needed.

### 1. Add the plugin for your OpenCode version

Run `opencode --version` if you are unsure which version you use. If your 2.x
executable is named `opencode2`, use that name in the commands below. Add the entry
to your existing global `~/.config/opencode/opencode.jsonc` or `opencode.json`
(under `$XDG_CONFIG_HOME/opencode` if set). Keep your other settings and plugins.

**OpenCode 2.x** (2.4.4 or newer)

This release uses host session metadata, VCS branch hints, and provider
service-tier options, so OpenCode 2.4.4 is the minimum supported host.

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [{ "package": "opencode-codex-memory@0.14.0" }],
}
```

**OpenCode 1.x** (1.18 or newer)

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugin": ["opencode-codex-memory@0.14.0"]
}
```

The examples pin a specific [npm release](https://www.npmjs.com/package/opencode-codex-memory).
On current OpenCode 2, use `opencode-codex-memory@latest` instead if you want
[automatic plugin updates](./docs/troubleshooting.md#updating-the-plugin).

<a id="2-restart-opencode-and-check-status"></a>

### 2. Check that memory is available

On OpenCode 2, saving the config reloads it. On OpenCode 1.x, restart the
process that runs OpenCode, including the server if you connect through an
IDE. See [apply and verify changes](./docs/configuration.md#apply-and-verify-changes)
if the plugin doesn't appear.

Start a conversation and ask **“Check my memory status.”** The agent can run
`memory_inspect` to show progress and any warnings.
[**`/memory-inspect`**](./docs/usage.md#memory-panel) opens your memory library
in the OpenCode 2 terminal UI and in OpenCode Desktop 2.4.2 or later. Find a
saved note or revisit a conversation recap. Memory V1 includes a handbook and
learned skills; Memory V2 keeps learned guidance in its summary. The current
conversation’s learning switch stays in reach; diagnostics live in **Activity**.
Both memory versions work on both supported OpenCode generations.

**Desktop · Memory V1**

![OpenCode Desktop Memory library beside a CSV export conversation, showing its learning switch, saved notes, learned skills and session recaps.](./docs/screenshots/desktop-memory-panel.png)

**Terminal · Memory V2**

![OpenCode terminal Memory library showing a CSV export summary, saved note and session recap, with keyboard shortcuts for search and conversation learning.](./docs/screenshots/tui-memory-panel.png)

## Try it

Use OpenCode normally. By default, a session becomes eligible for learning
after **6 hours of inactivity**, and consolidation combines learned material
into memory. The work runs in the background while OpenCode is running;
an empty memory immediately after installation is normal.

To try memory immediately, open **Library → New note** on OpenCode 2 or ask
**“Remember that I deploy this project with `make release`.”** The note is
searchable as soon as it is saved. The summary changes on a later
consolidation.

In a later conversation, try:

- “What do you know about how I work?”
- “What was I working on in this repo last week?”

Memory is **global across projects**. Project-specific details carry context
about where they came from, while general preferences can follow you into a
new repo. Files live under `~/.local/share/opencode/` by default. See
[Storage and privacy](./docs/storage-and-privacy.md) for the layout, model-call
privacy, backups, and relocation.

## Start here

| I want to…                                          | Read                                                 |
| --------------------------------------------------- | ---------------------------------------------------- |
| Recall past work, save a note, or pause learning    | [Using memory](./docs/usage.md)                      |
| Choose or switch memory behavior                    | [Memory V1 and Memory V2](./docs/memory-versions.md) |
| Set models, learning frequency, or other options    | [Configuration](./docs/configuration.md)             |
| Find, back up, move, or reset my data               | [Storage and privacy](./docs/storage-and-privacy.md) |
| Share with Codex CLI or import Claude Code memories | [Integrations](./docs/integrations.md)               |
| Fix missing memory or check an update               | [Troubleshooting](./docs/troubleshooting.md)         |

## Learn more and contribute

- [How memory works](./docs/how-ai-memory-works.md) — the illustrated explanation
  of learning, recall, and forgetting.
- [Changelog](./CHANGELOG.md) — release history.
- [Contributing](./CONTRIBUTING.md) — development setup and the Codex parity policy.
- [Architecture](./ARCHITECTURE.md) — implementation map and host adaptations.

## License

Apache 2.0 — the same license as [OpenAI Codex](https://github.com/openai/codex),
whose memory system this project ports. See [`LICENSE`](./LICENSE) and
[`NOTICE`](./NOTICE). Not affiliated with the Codex project.
