# Memory V1 and Memory V2

[Documentation home](../README.md#start-here)

**Memory V1 is the default; Memory V2 is opt-in.** They are two ways to learn
and recall memory on the same OpenCode 2 host. Updating OpenCode or the plugin
does not switch your memory version.

[Compare versions](#which-version-do-i-need) · [Try V2 alongside V1](#try-memory-v2-with-an-existing-memory-v1-store) · [Start directly with V2](#start-directly-with-memory-v2) · [Switch back to V1](#switch-back-to-memory-v1)

## Which version do I need?

Keep **V1** if you like a searchable handbook and reusable skills. Try **V2**
if one-off instructions too often show up as standing preferences.

For example, “show me a plan before editing **this**” can become a broad
planning preference in Memory V1. Memory V2 aims to retain it as a request
from that task unless you state it as a general preference or repeat it
across tasks.

|                  | Memory V1                                                                                    | Memory V2                                                                                                                                                                             |
| ---------------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Learned guidance | A short summary directs the agent to a handbook (`MEMORY.md`), skills, and session recaps.   | The summary contains the guidance and points directly to recaps for evidence.                                                                                                         |
| Library          | Open the summary and handbook in **All**, or filter by **Notes**, **Skills**, or **Recaps**. | Open **Memory summary** in **All**, or filter by **Notes** or **Recaps**. There is no generated handbook or Skills filter. An older skill file can still appear in search or **All**. |

![Memory V1 routes through a handbook and can write reusable skills. Memory V2 keeps learned guidance in its summary and points directly to recaps.](memory-v1-v2.svg)

Both versions are based on [OpenAI Codex](https://github.com/openai/codex).
See [how memory works](how-ai-memory-works.md) for what they share, or
[Codex sharing](integrations.md#sharing-memory-with-the-codex-cli) for how
the integration selects a store on the Codex side.

## How reading and learning are selected

Put these settings in your plugin's [options object](configuration.md#where-to-put-options).
`version` chooses the default for new conversations; `dual_write` controls
whether both stores learn in the background.

| Plugin options                                   | New sessions read | Background learning writes |
| ------------------------------------------------ | ----------------- | -------------------------- |
| `"version": "v1", "dual_write": false` (default) | Memory V1         | Memory V1                  |
| `"version": "v1", "dual_write": true`            | Memory V1         | Both versions              |
| `"version": "v2", "dual_write": true`            | Memory V2         | Both versions              |
| `"version": "v2", "dual_write": false`           | Memory V2         | Memory V2                  |

**Start a new conversation after switching versions.** A conversation selects
its store on its first prompt or when you save a note from it, whichever comes
first. Recall, notes, and citations keep using that store across restarts.
Forks inherit their parent's selection and learning state. Opening the Library
or running `memory_inspect` does not select a store.

Check the version beside **All projects** in the Library, or ask the agent to
run `memory_inspect` and look for `read_version`. From Home, the Library shows
the configured default.

With dual-write, both stores learn independently from eligible conversations,
using additional model calls. Existing memory is not converted or copied.
Explicit notes go only to the selected store.

## Try Memory V2 with an existing Memory V1 store

### 1. Build Memory V2 while continuing to use Memory V1

Add these fields to your existing plugin options, using the
[configuration example](configuration.md#where-to-put-options):

```json
{
  "version": "v1",
  "dual_write": true
}
```

[Apply the configuration](configuration.md#apply-and-verify-changes), then
continue working normally while both pipelines learn.

### 2. Check readiness and the new summary

Open **`/memory-inspect` → Activity** (expand **Details** on Desktop), or ask
the agent to run `memory_inspect`. **`v2_ready: true`** means there is a valid
V2 summary and one successful consolidation used at least **20 distinct
sessions** by default. The count is from a single run, not a total across runs.

If it is not ready, check `v2_not_ready_reason` and, for failed consolidation,
`pipeline_v2_phase2_last_error` and `pipeline_v2_phase2_retry_at`. Those
fields describe the V2 writer even while your conversation reads V1.

Read `memories_v2/memory_summary.md` under your [memory home](storage-and-privacy.md#where-your-data-lives)
before switching. Readiness reports progress; you can switch at any time.

<details>
<summary>Summary format and diagnostic fields</summary>

- The first line is `v1`, the file-format marker. To check which store the
  conversation uses, read `read_version`. The required headings are
  `## User Profile`, `## User preferences`, `## General Tips`, and
  `## What's in Memory`. LF and CRLF are supported; a leading UTF-8 BOM is not.
- `v2_summary_bytes` reports the full file size (`unknown` if unreadable).
  Consolidation aims for 9,000 UTF-8 bytes. A larger valid summary can still
  be ready. Only the injected copy is capped at 9,999 UTF-8 bytes, including a
  truncation marker between the preserved beginning and end.
  `v2_injected_summary_bytes` reports that size, excluding read-path
  instructions. Codex splits its V2 read-path instructions, summary included,
  into fragments of at most 8,900 bytes; this plugin instead injects them with
  the capped summary as one block.
- `min_consolidated_threads` on `memory_inspect` changes the reporting
  threshold (1–4096) for that check. Pruning does not lower the recorded
  count; resetting memory clears it.

</details>

### 3. Switch new conversations to Memory V2

Change the options to:

```json
{
  "version": "v2",
  "dual_write": true
}
```

Apply the config and start a **new conversation**. Run `memory_inspect`
there to verify `read_version: v2`.

### 4. Choose whether to keep both writers

Keep `dual_write: true` while evaluating Memory V2 if you want Memory V1 to
continue learning too. Once you want only Memory V2 to learn, set
`dual_write: false` and apply the config.

## Start directly with Memory V2

If you are starting fresh or are comfortable building a new store from
eligible session history, set these plugin options:

```json
{
  "version": "v2",
  "dual_write": false
}
```

Apply the config and begin a new conversation. There is no readiness gate
that prevents using Memory V2. Its summary may initially be empty; existing
Memory V1 files are kept in their separate workspace.

## Switch back to Memory V1

Set `version: "v1"`, apply the config, and start a new conversation. Leave
`dual_write: true` if you still want both versions to learn; use `false` if
you want only Memory V1 learning.

If dual-write was off while you used Memory V2, Memory V1 did not learn during
that time. Once re-enabled, it can process sessions that are still eligible;
older sessions may be outside the extraction age window. Queued consolidation
for an inactive store resumes when its writer is enabled again.

For paths and shared data, see [Where your data lives](storage-and-privacy.md#where-your-data-lives).
If you want to delete memory rather than switch stores, see
[Editing, deleting, and resetting](storage-and-privacy.md#editing-deleting-and-resetting).
