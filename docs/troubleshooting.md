# Troubleshooting

[Documentation home](../README.md#start-here)

Open **`/memory-inspect` → Activity** for the current status and recovery
actions, or ask the agent to run **`memory_inspect`**. Checking status is
read-only. Use **Library** to see published files available to the conversation.

Version 1.0 requires OpenCode 2.4.4 or newer.

## Memory has not appeared yet

An empty store immediately after installation is normal. By default,
sessions need six hours of inactivity, extraction processes up to two
sessions per pass, and consolidation has its own six-hour cooldown.
OpenCode must be running for background work to happen. Sessions with
nothing durable to retain can produce no output.

First check **All projects · Memory V1/V2** in Library. In V2, no handbook
or Skills filter is expected: open **Memory summary** under **All**.
If **Activity** shows stored recaps but the library is empty, check when
consolidation last ran. Extraction saves records to the database; a
consolidation pass publishes the selected recaps to the library. You can
save a **New note** immediately, even in an empty store.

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

| Symptom                                                                     | Check or action                                                                                                                                                                                                                                                                             |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Config changed, but behavior did not                                        | Check the plugin's effective options and warnings. Put options inside the plugin entry and [apply the config](configuration.md#apply-and-verify-changes) on the server you're connected to.                                                                                                 |
| Switched to Memory V2, but still see Memory V1                              | Start a new conversation. Existing sessions keep the memory version selected on their first memory use, even across restarts.                                                                                                                                                               |
| Memory V2 summary starts with `v1`                                          | That first line is the summary **file-format marker**, not the selected memory behavior. Check `read_version` instead.                                                                                                                                                                      |
| `v2_ready` stays false                                                      | Read `v2_not_ready_reason` and `v2_summary_bytes`. Memory V2 needs a readable, valid summary and one successful consolidation consuming at least 20 distinct sessions by default. See [readiness](memory-versions.md#2-check-readiness-and-the-new-summary).                                |
| `discovery` failed or the panel says **Unavailable**                        | Check OpenCode's server as described below. Existing memory can still be recalled.                                                                                                                                                                                                          |
| `discovery` says `ok`, but `v2_discovery_source` is `observed`              | Only this process's observed sessions were listed. Check `v2_discovery_warning` for the global discovery failure; the memory panel also reports it.                                                                                                                                         |
| Extraction errors mention rate limits or exhausted budgets                  | Check `provider_capacity_backoff` and retry times. Capacity errors retry after about an hour when quota returns; `other_exhausted` indicates other exhausted failures. On OpenCode 2, add [backup models](configuration.md#backup-models) to keep learning while one model is out of quota. |
| Consolidation never completes                                               | Read each writer's `pipeline_v1_phase2_last_error` / `pipeline_v2_phase2_last_error` and agent health. Failed artifacts leave workspace changes for a later retry.                                                                                                                          |
| Codex sharing uses the wrong store                                          | Exchange follows `$CODEX_HOME/config.toml` `memories.version`, not a `--profile` file, project config, or `codex -c` override. See [Integrations](integrations.md).                                                                                                                         |
| Extraction says the model returned an incomplete or invalid recap           | The original conversation is intact. Check the extraction model in **Activity**. If the error repeats, choose another `extract_model`, then **Retry extraction**.                                                                                                                           |
| Retry is unavailable                                                        | Read the reason beside the action in **Activity**. Let active jobs finish, allow the affected conversation to go idle, or wait for the provider's retry time, as indicated.                                                                                                                 |
| Retrieval tools are missing, or the agent says they are not in this runtime | Check `use_memories` and `dedicated_tools`. On OpenCode 2 these are ordinary tools outside `execute`. `memory_inspect`, `memory_mode`, and `memory_retry` remain available.                                                                                                                 |

### Desktop panel is missing or says “Memory unavailable”

OpenCode Desktop loads the panel from the server it runs. Select that
server and check **Settings → Extensions → Plugins**. The plugin must be
configured globally and its Desktop UI enabled. If the panel opens but can't
connect, choose **Try connection again**. ACP and browser clients can use
the [memory tools](usage.md#tools-the-agent-can-use) without a panel.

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
   if you're coming from OpenCode 1.
2. Update the package pin in your [global config](configuration.md#where-to-put-options).
   If you use the legacy `plugin` field, move this entry to `plugins` and keep
   its options in the entry's `options` object. Keep a single entry for this plugin.
3. Keep the same memory home to preserve both memory workspaces and the
   shared session database. This upgrade does not switch your memory version.

### Change a package pin

1. Check the [npm release](https://www.npmjs.com/package/opencode-codex-memory)
   and [changelog](../CHANGELOG.md).
2. Change only the package pin in your existing plugin entry, for example
   `opencode-codex-memory@0.14.0`. Keep your options.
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

Updating the plugin release is separate from selecting **Memory V2**.
For that change, use the [memory-version guide](memory-versions.md).
