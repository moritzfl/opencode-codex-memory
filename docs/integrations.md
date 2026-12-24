# Sharing and importing memory

[Documentation home](../README.md#start-here) · [Configuration](configuration.md)

These optional integrations work with either memory version and are off by
default. [Codex CLI](#sharing-memory-with-the-codex-cli) supports import and
export. [Claude Code](#importing-memory-from-claude-code) supports import.
If [both stores learn](memory-versions.md#how-reading-and-learning-are-selected),
both import; only the configured default store exports to Codex.

Examples on this page are **plugin options**. Put them in the
[options object in your config](configuration.md#where-to-put-options),
then [apply the config](configuration.md#apply-and-verify-changes). Leave
background learning enabled: copies are exchanged during consolidation,
not when you open Library or save the configuration.

## Sharing memory with the Codex CLI

Enable either direction or both:

```json
{
  "codex_interop": {
    "import": true,
    "export": true
  }
}
```

- **Import:** during this plugin's consolidation, durable memory from Codex is
  copied into each active writer's workspace with instructions and an origin tag.
  The consolidator folds those copies. The files themselves are not rewritten.
- **Export:** after successful consolidation, that writer's validated memory is
  copied where Codex can merge it on its next consolidation pass.

No changes to Codex's config are required. The plugin reads
`$CODEX_HOME/config.toml` `[memories] version` and uses that store:
`memories/` for Memory V1, or `memories_v2/` for Memory V2. An explicit
`version` always wins. When the key is unset, the plugin follows the same
observable signal Codex uses for fresh profiles (since **2026-10-22**,
[#56211](https://github.com/openai/codex/pull/56211), `a390571745`):
`memories.dual_write = false` keeps Memory V1; otherwise an existing `memories/`
workspace selects Memory V1, an existing `memories_v2/` workspace selects
Memory V2, and with neither present it falls back to Memory V1 — there is
nothing to exchange yet. A leftover `memories/` handbook is ignored when the file selects
Memory V2. `dual_write` does not select a store by itself; it only keeps the
unset-version fallback on Memory V1 when `false`.

That file is not always the version Codex injects. A selected profile file
(`--profile`), a trusted project config, or a `codex -c memories.version=...`
override can point Codex at the other store. Those are not merged. If they
disagree with `config.toml`, exchange follows the file, not the live session.

Codex must already have created that workspace; the plugin does not bootstrap
it. Codex's primary memory files are not rewritten in place. Export writes an
extension under the selected store that Codex's consolidator can read.

When sharing, V1 offers `MEMORY.md` and `memory_summary.md`; V2 offers only
`memory_summary.md`. V2 incorporates imported guidance into its summary.
References to Codex recaps in an imported summary do not resolve locally
because the recaps are not copied.

### Codex options

All fields are inside `codex_interop`:

| Option       | Default                             | Meaning                                                        |
| ------------ | ----------------------------------- | -------------------------------------------------------------- |
| `import`     | `false`                             | Bring Codex's selected memory store into each active writer.   |
| `export`     | `false`                             | Offer the configured read version's validated memory to Codex. |
| `codex_home` | `$CODEX_HOME`, otherwise `~/.codex` | Codex CLI's data location.                                     |

The exchange instructions use `[from codex]` / `[from opencode]` tags and tell
each consolidator to skip re-importing the other side's content, limiting
feedback loops. Overlapping Codex and plugin memory roots disable exchange.

Check `memory_inspect` for each writer's resolved path and `codex_interop` status.

### Stop Codex sharing

Set the direction you want to stop (`import` or `export`) to `false`, or remove
`codex_interop` to stop both. Apply the config. Previously merged memories and
staging copies remain on each side.

To remove local import staging too, first turn import off. Then remove only
`extensions/codex_import/` under each workspace that imported it (`memories/`,
`memories_v2/`, or both). A later consolidation in each active store can
remove entries supported only by those copies. This does not change Codex's
original files.

## Importing memory from Claude Code

Enable import of Claude Code's project memories:

```json
{
  "claude_import": {
    "enabled": true
  }
}
```

On a later consolidation pass, durable facts from Claude's memories can join
OpenCode's own learned content. Project details retain project context;
general preferences can appear in the global summary. Nothing is written
back to Claude Code.

### Claude options

All fields are inside `claude_import`:

| Option        | Default                 | Meaning                                                                                 |
| ------------- | ----------------------- | --------------------------------------------------------------------------------------- |
| `enabled`     | `false`                 | Turn import on.                                                                         |
| `claude_home` | `~/.claude`             | Claude Code's data location.                                                            |
| `projects`    | All resolvable projects | Optional allowlist of Claude project folder IDs. An empty list also means all projects. |

To find project IDs, list Claude's project directories:

```sh
ls ~/.claude/projects
```

Use those folder names, rather than your working directory paths:

```json
{
  "claude_import": {
    "enabled": true,
    "projects": ["-Users-you-Desktop-git-my-app"]
  }
}
```

Use exact folder names, including capitalization. An invalid entry, such as
an empty string, hidden folder, or path, disables the entire import and
leaves existing copies in place. Check `memory_inspect` for configuration warnings.

For each selected project with Markdown files, the plugin checks up to four
recent session files, newest first, for the directory the session started in.
It reads only complete records in the first 64 KiB and skips sessions that were
continued elsewhere. The first directory that still exists wins. If a truncated
session leaves the answer unknown, the plugin skips that project and keeps its
last scoped copy. Claude import and Codex sharing have separate staging
directories.

### Stop or narrow Claude import

To stop all further import, set `enabled: false` or remove `claude_import`,
then apply the config. Already merged memory and staging copies remain.

To remove staging copies too, turn import off first, then delete
`extensions/external_agent_import/` from each memory workspace that imported
Claude data. Keep import off or a later pass will recreate them. The next
consolidation can remove knowledge supported only by those deleted inputs.

To stop importing only some projects, keep import enabled and remove their
IDs from a **nonempty** `projects` allowlist. Removing the entire list or
leaving it empty imports all projects. Dropped projects, or deleted source
memories, have their staging copies removed on the next pass. Their derived
content is cleaned up through consolidation rather than deleted instantly.

If you run another plugin that writes the same long-term memory store,
choose one writer to avoid conflicting edits. For workspace locations and
backups, see [Storage and privacy](storage-and-privacy.md).
