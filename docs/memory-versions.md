# Memory V1 and Memory V2

[Documentation home](../README.md#start-here) · [Configuration](configuration.md)

**Both Memory V1 and Memory V2 are direct ports from
[OpenAI Codex](https://github.com/openai/codex), which offers the same two
memory versions.** This plugin brings each version's learning and recall
behavior to OpenCode, with adaptations for OpenCode's plugin APIs.

## Which version do I need?

**Memory V1 is this plugin's default; Memory V2 is opt-in.** Both work on
OpenCode 2. Choose based on how you want memory to behave.

Both versions learn from past sessions in the background, inject a small
summary, and keep their data locally. Their difference is how they turn
individual requests into long-term guidance.

|                      | Memory V1 — plugin default                                                       | Memory V2 — opt-in                                                              |
| -------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| Main goal            | Anticipate your working style from past tasks                                    | Preserve task history and be more cautious about inferring standing preferences |
| What the agent reads | A summary that points to a searchable handbook (`MEMORY.md`), recaps, and skills | A summary containing the memory itself, with recaps for additional evidence     |
| Standing preferences | More willing to promote task-level instructions into reusable guidance           | Looks for an explicit default or evidence across distinct tasks                 |
| Trade-off            | Can overgeneralize a one-time request                                            | May need more repetition or clarification; no handbook to search                |
| Workspace            | `memories/`                                                                      | `memories_v2/`                                                                  |

For example, “show me a plan before editing **this**” can become a broad
planning preference in Memory V1. Memory V2 aims to retain it as a request
from that task unless you state it as a general preference or repeat it
across tasks. Neither version makes memory a guarantee of current facts.

Keep Memory V1 if its recall suits you. Consider Memory V2 if memory keeps
applying one-off instructions to unrelated work. For an illustrated explanation
of the underlying changes, see [the design comparison](how-ai-memory-works.md#memory-v1-and-memory-v2).

**If you also use Codex CLI:** its [fresh-profile default changed to V2](https://github.com/openai/codex/pull/56211)
on 2026-10-22 when memory is enabled, no `memories/` directory exists, no
`memories.version` is set, and `memories.dual_write` is not `false`. An explicit
Codex version wins. This plugin keeps V1 as its default independently.

## How reading and learning are selected

`version` chooses the default for new sessions. `dual_write` chooses whether
one or both versions learn in the background:

| Plugin options                         | New sessions read | Background learning writes |
| -------------------------------------- | ----------------- | -------------------------- |
| `"version": "v1", "dual_write": false` | Memory V1         | Memory V1                  |
| `"version": "v1", "dual_write": true`  | Memory V1         | Both versions              |
| `"version": "v2", "dual_write": true`  | Memory V2         | Both versions              |
| `"version": "v2", "dual_write": false` | Memory V2         | Memory V2                  |

This table assumes `generate_memories: true`. A conversation normally records
its version on the first prompt; saving a note from it can select its store
earlier. Its summary, retrieval tools, explicit notes, and citations keep
using that workspace across restarts. Forks inherit the parent conversation's
selection and learning state. **Start a new conversation after switching
versions** to use the new default.

Browsing or searching in [Library](usage.md#memory-panel) does not lock in
a version, and `memory_inspect` only reports the selection. The label beside
**All projects** names the store for the current conversation. Home shows
the configured default.

Dual-write means both pipelines learn independently from eligible conversation
history. It adds model calls; it does not copy or convert the existing Memory
V1 handbook into Memory V2. An explicit “remember this” note is saved only to
the requesting session's selected workspace.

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

Ask the agent to run `memory_inspect`, or open **`/memory-inspect` → Activity**
in the OpenCode 2 terminal or Desktop (expand **Details** on Desktop).
**`v2_ready: true`** means:

- Memory V2 currently has a valid summary; and
- at least one successful Memory V2 consolidation consumed **20 distinct
  sessions** by default.

The count is the largest number of distinct sessions consumed by one
successful consolidation, not a sum across runs. Consolidating the same one
session repeatedly cannot reach 20. Pruning does not reduce this count;
resetting memory clears it.

If readiness is false, `v2_not_ready_reason` explains whether the current V2
summary is unreadable or invalid, or the successful-consolidation count is too
low. `v2_summary_bytes` reports its UTF-8 size (`unknown` if it cannot be read).
The summary must start with the exact line `v1` and contain the four required
headings. LF and CRLF are accepted; a leading UTF-8 BOM is not.

Consolidation aims for at most 9,000 UTF-8 bytes, but an oversized, structurally
valid summary does not block successful consolidation or readiness. Injection
caps the summary at **9,999 UTF-8 bytes**, including an explicit truncation
marker, preserving the beginning and end on character boundaries. The full
file stays available through `memory_read` and `memory_search`.
`v2_injected_summary_bytes` reports the bounded payload; read-path instructions
are additional to that budget. These diagnostics do not modify the summary.

During dual-write, check `pipeline_v2_phase2_last_error` and
`pipeline_v2_phase2_retry_at` even when `read_version` is V1. The unprefixed
summary token estimate and consolidation details describe the session's read
version, not necessarily V2. The OpenCode 2 inspector also shows the V2 failure
reason, byte count, and per-writer consolidation errors.

Readiness is a progress indicator, not a quality guarantee or a switch. Read
`memories_v2/memory_summary.md` under your [memory home](storage-and-privacy.md#where-your-data-lives)
to assess the result. The `min_consolidated_threads` argument to
`memory_inspect` can change the reporting threshold (1–4096); it does not
change configuration or memory behavior.

### 3. Switch new conversations to Memory V2

Change the options to:

```json
{
  "version": "v2",
  "dual_write": true
}
```

Apply the config and start a **new conversation**. Run `memory_inspect`
there to verify `read_version: v2`. Older conversations retain their original
selection. In a V2 Library, **All**, **Notes**, and **Recaps** are the expected
filters: learned procedures live in the summary, so no Skills folder is needed.

### 4. Choose whether to keep both writers

Keep `dual_write: true` while evaluating Memory V2 if you want Memory V1 to
continue learning too. Once you want only Memory V2 to learn, set
`dual_write: false` and apply the config.

**Codex CLI imports** and [Claude Code import](integrations.md) both run for
each active writer. A Memory V2 writer receives copies under its extensions
folder and folds them into the summary. Only the configured `version` exports.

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

## Shared controls and separate data

- Each version has its own workspace and extraction/job database. `memory.db`
  also holds shared session metadata, so it is still needed with Memory V2.
- Disabled/polluted session flags apply to both writers.
- Deleting a session removes its extracted records from both stores and queues
  forgetting; consolidated text is updated on a later pass.
- **Reset memory** in the OpenCode 2 panel
  clears **both** memory workspaces and their learned state. Session modes
  and per-session memory-version selections are preserved.

See [Storage and privacy](storage-and-privacy.md) before backing up, moving,
or resetting a store.
