# Troubleshooting

[Documentation home](../README.md#start-here)

Open **`/memory-inspect` → Activity** for the current status and recovery
actions, or ask the agent to run **`memory_inspect`**. Checking status is
read-only. Use **Library** to see published files. If the panel offers a retry,
see [which action to use](usage.md#check-activity-or-recover-from-a-failure).

## Memory has not appeared yet

An empty store immediately after installation is normal. Check
[when learning runs](usage.md#what-to-expect-after-installation) first.
If **Activity** shows stored recaps but **Library** is still empty, check
when consolidation last ran: it publishes the recaps that extraction saved.
For missing filters or a different store than expected, see
[which version you're using](memory-versions.md#how-reading-and-learning-are-selected)
and [what its Library contains](memory-versions.md#which-version-do-i-need).

In `memory_inspect`, check:

| Field                                                                                                       | What it tells you                                                                                                                                                 |
| ----------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `read_version`, `memory_root`                                                                               | Which memory version and workspace this conversation uses                                                                                                         |
| `pipeline_v1`, `pipeline_v2`                                                                                | Progress for each memory store present                                                                                                                            |
| `stage1_outputs`, `stage1_jobs`                                                                             | How much extraction has completed and whether jobs are waiting or failing                                                                                         |
| `phase2_status`, `phase2_last_error`                                                                        | Whether consolidation has run, is waiting, or failed                                                                                                              |
| `pipeline_v1_phase2_last_error`, `pipeline_v2_phase2_last_error` and corresponding `phase2_retry_at` fields | Each writer's consolidation failure and retry time, including the shadow writer                                                                                   |
| `v2_not_ready_reason`, `v2_summary_bytes`                                                                   | Why Memory V2 is not ready, and its summary size in UTF-8 bytes, regardless of the selected read version                                                          |
| `discovery`                                                                                                 | Whether the plugin could find past conversations                                                                                                                  |
| `v2_discovery_source`, `v2_discovery_warning`                                                               | OpenCode 2 listing source: `service`/`context` for global discovery, `observed` for a limited fallback, or `not_checked`; the warning includes the failure reason |
| `config_warnings`, effective options                                                                        | What configuration actually took effect                                                                                                                           |
| `agent_config` and agent health                                                                             | Whether memory helpers have the required setup and permissions                                                                                                    |

To try a shorter wait, set `min_rollout_idle_hours: 1` (the minimum) and
[apply the config](configuration.md#apply-and-verify-changes). In **Activity**,
**Consolidate now** skips the consolidation cooldown but still respects session
eligibility.

## Common symptoms

| Symptom                                                                     | Check or action                                                                                                                                                                                                                              |
| --------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Config changed, but behavior did not                                        | Check effective options and [apply the config](configuration.md#apply-and-verify-changes). Fully restart OpenCode after changing memory options.                                                                                             |
| Unexpected memory version, `v1` header, or `v2_ready: false`                | Check [which store this conversation uses](memory-versions.md#how-reading-and-learning-are-selected) or [V2 readiness and summary format](memory-versions.md#2-check-readiness-and-the-new-summary).                                         |
| `discovery` failed or the panel says **Unavailable**                        | Check OpenCode's server as described below. Existing memory can still be recalled.                                                                                                                                                           |
| `discovery` says `ok`, but `v2_discovery_source` is `observed`              | Only this process's observed sessions were listed. Check `v2_discovery_warning` for the global discovery failure; the memory panel also reports it.                                                                                          |
| Waiting for background models                                               | Check `provider_capacity_backoff` and retry times. [Backup models](configuration.md#backup-models) let learning continue when one model is out of quota. An earlier error in the retry queue does not mean all models are currently blocked. |
| Consolidation never completes                                               | Read each writer's `pipeline_v1_phase2_last_error` / `pipeline_v2_phase2_last_error` and agent health. Failed artifacts leave workspace changes for a later retry.                                                                           |
| Codex sharing uses the wrong store                                          | Exchange follows `$CODEX_HOME/config.toml` `memories.version`, not a `--profile` file, project config, or `codex -c` override. See [Integrations](integrations.md).                                                                          |
| Extraction says the model returned an incomplete or invalid recap           | The original conversation is intact. Check the extraction model in **Activity**. If the error repeats, choose another `extract_model`, then **Retry extraction**.                                                                            |
| Retry is unavailable                                                        | Read the reason beside the action in **Activity**. Let active jobs finish, allow the affected conversation to go idle, or wait for the provider's retry time, as indicated.                                                                  |
| Retrieval tools are missing, or the agent says they are not in this runtime | Check `use_memories` and `dedicated_tools`. On OpenCode 2 these are ordinary tools outside `execute`. `memory_inspect`, `memory_mode`, and `memory_retry` remain available.                                                                  |
| `Conflicting memory configuration`                                          | Make `home` and other options identical. Identical reloads are coordinated; after a real conflict, fully restart OpenCode before changing options.                                                                                           |

### Desktop panel is missing or says “Memory unavailable”

The panel requires OpenCode Desktop 2.6+. Desktop and the remote server both
need [2.6.6+](https://github.com/anomalyco/opencode/releases/tag/v2.6.6) to
load the panel from that server. Use
[2.6.7+](https://github.com/anomalyco/opencode/releases/tag/v2.6.7)
for stricter isolation between servers.

Select the conversation’s server in **Settings → Extensions → Plugins**.
Check that the plugin is configured globally on that server and its Desktop
UI is enabled. If the panel opens but can't connect, choose **Activity →
Try connection again**. ACP and browser clients can use the
[memory tools](usage.md#tools-the-agent-can-use) without a panel.

### Configuration reload conflicts

Identical reloads delegate to one process-wide runtime owner. A conflicting
setup is rejected before another home opens or the active writers change.
Overlapping reloads keep the current owner; new code takes over after the last
location drains. After changing `home` or other options, fully restart OpenCode.
Upgrading from a release without runtime-owner coordination, or crossing a
runtime ABI boundary, also requires a full restart. A drain or DB close failure
is fail-closed: later setups report that a full restart is required. Do not keep
reloading in that state.

## Check OpenCode's server

Check the shared service:

```sh
opencode service status
```

Use `opencode service restart` if the shared service is unhealthy. If an IDE
manages a separate server, check that process instead. When neither the
plugin context nor a registered service supplies a global session list,
learning can be limited to conversations seen by this process. Existing
memory can still be recalled.

Confirm that the server you're connected to is a
[supported version](../README.md#install), then check `memory_inspect` for
remaining discovery errors.

The plugin runs inside OpenCode's Bun process. You do not need to install or
launch it as a standalone Node application.

## Updating the plugin

### Upgrading to 1.0

1. If your host is older than OpenCode 2.4.4, keep the plugin at `0.14.0`
   until you can upgrade OpenCode. See the [OpenCode migration guide](https://opencode.ai/docs/migrate-v1)
   if you're coming from OpenCode 1. The Desktop Memory panel additionally
   requires OpenCode 2.6.0 or newer; older supported hosts retain server/TUI
   functionality but do not load the Psychoscript GUI.
2. Update the package pin in your [global config](configuration.md#where-to-put-options).
   If you use the legacy `plugin` field, move this entry to `plugins` and keep
   its options in the entry's `options` object. Keep a single entry for this plugin.
3. Keep the same memory home to preserve both memory workspaces and the
   shared session database. This upgrade does not switch your memory version.

### Change a package pin

1. Check the [npm release](https://www.npmjs.com/package/opencode-codex-memory)
   and [changelog](../CHANGELOG.md).
2. Change only the package pin in your existing plugin entry, for example
   `opencode-codex-memory@1.0.4`. Keep your options.
3. [Apply the configuration](configuration.md#apply-and-verify-changes) and
   check memory status.

On current **OpenCode 2**, an exact pin stays fixed. To follow stable releases
automatically, use `opencode-codex-memory@latest` in the same entry. A bare
`opencode-codex-memory` stays on its installed version until you request an
update. `opencode plugin check` reports available updates;
`opencode plugin update opencode-codex-memory` updates an eligible package,
but does not advance an exact pin. See [OpenCode's plugin update rules](https://opencode.ai/docs/plugins#manage).

An optional helper command is available at
[`commands/update-plugins.md`](commands/update-plugins.md). Copy it to
`~/.config/opencode/commands/update-plugins.md`, then run
`/update-plugins`. It checks all pinned npm plugins and asks before editing.
This command is a separate convenience file, not installed with the plugin.
