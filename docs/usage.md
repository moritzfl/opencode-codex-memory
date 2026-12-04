# Using memory

[Documentation home](../README.md#start-here)

After [installation](../README.md#install), use OpenCode normally. The plugin
learns in the background and makes past context available to later
conversations. You can steer it with ordinary requests.

## What to expect after installation

Memory takes time to build:

1. A session becomes eligible for **extraction** after six hours of inactivity
   by default. Sessions older than ten days are skipped by default.
2. Extraction records useful information from eligible sessions. A conversation
   with nothing durable to retain can produce no memory.
3. **Consolidation** combines extracted records and explicit notes into the
   files used for recall. It normally has a six-hour cooldown.
4. Later model requests receive the updated summary automatically.

The pipeline runs while OpenCode is running, triggered by conversation
activity and idle events. It is not a separate scheduled service that keeps
learning after OpenCode stops. See [Configuration](configuration.md#frequency-and-retention)
to adjust the thresholds.

## Recall past work

Try asking:

- “What do you know about how I work?”
- “What was I working on in this repo last week?”
- “How did we fix the deployment issue last time?”

The agent receives a compact summary and can look up supporting memory files
when useful. Memory V1 uses a handbook and recaps; Memory V2 primarily uses
the summary and follows recap pointers for more detail. See
[Memory V1 and Memory V2](memory-versions.md) if you want to choose between them.

Memory is historical context. The agent is instructed to verify facts that
may have changed when verification is useful, and to distinguish recalled
information from currently confirmed behavior.

For a question such as “What did we decide last week?”, `memory_search` can
limit results to dated recaps and explicit notes. Undated documents such as
the handbook do not appear in a date-filtered search.

## Save or correct a note

On OpenCode 2, open **Library → New note**, enter up to 4,000 characters, and
save. Or say “Remember that I deploy this project with `make release`.” With
the default tools enabled, the agent saves a note using `memory_add_note`.
Either way, you can find it immediately, even before your first session has
been processed.

For a correction, be explicit: “Update your memory: we now use `bun test`, not
`npm test`, in this repo.” The correction is recorded as a note for the
consolidator. It does not rewrite the summary immediately.

Notes go to the current conversation's selected memory version. During
dual-write, they are not copied directly to the other workspace. See
[reading and learning selection](memory-versions.md#how-reading-and-learning-are-selected).

## Check progress

Ask “Check my memory status” to have the agent run **`memory_inspect`**. It
shows the current session's memory version, both pipelines' progress when
present, effective options, resolved storage paths, recent errors, and config
warnings. Checking status does not start learning.

## Memory panel

On **OpenCode 2**, open **`/memory-inspect`** or choose **Inspect memory** from
the command palette. The panel works with both memory implementations and
refreshes while open. Because memory is global, work from another window can
appear here too.

- **Desktop (2.4.2 or newer):** Click **Memory** above the composer, or add the
  **Memory** tab from the side panel’s **+** menu. Narrow windows open Memory
  in its own view. Configure the plugin globally in `opencode.json(c)` so
  Desktop can load its GUI. The panel appears in sessions on Desktop’s own
  server. **Inspect memory** from Home opens the global view.
- **Terminal:** A compact **Memory** indicator appears in the sidebar.
- **ACP, browser, and OpenCode 1.x:** Ask the agent to use the
  [memory tools](#tools-the-agent-can-use).

The panel opens to **Library**. In a conversation, **Learn from this
conversation** stays at the top of every view. Click its switch, or press
`l` in the terminal, to change just that conversation. The preference is
saved across restarts. If global learning is paused, the header says so.

| View         | Use it to…                                                                 |
| ------------ | -------------------------------------------------------------------------- |
| **Library**  | Find and read memory, open a source conversation, or save a note.          |
| **Activity** | Check what the writers are doing, see what's blocking a retry, or run one. |
| **Settings** | Change recall or learning for all projects, or confirm a reset.            |

### Find something in the library

The version beside **All projects** is the store you're browsing: the
conversation's selected version, or the configured default from Home.
Browsing and searching don't call a model or select a version for the
conversation. Search matches text inside published items, including long
documents; it does not search chat transcripts or unpublished extractions.

- **Memory V1:** Open the summary or handbook from **All**, or filter by
  **Notes**, **Skills**, or **Recaps**.
- **Memory V2:** Open the summary from **All** for learned guidance; filter
  by **Notes** or **Recaps**. If an older skill file exists in this store,
  it remains readable in **All** and search as a **Saved skill file**.

When a note or recap includes a source, choose **Open source conversation**
to return to the chat. On Desktop, **Add to draft** (or **Add page to draft**
for a long document) quotes it without sending a message. **Copy path** copies
its path relative to the memory workspace. **New note** saves directly to this
library, including when automatic learning or agent recall is off.

### Check activity or recover from a failure

**Activity** shows progress for extraction and consolidation. On Desktop,
expand **Details** for each writer's progress, context usage, and setup.
In the terminal, scroll below the recovery actions. Choose an action based on
what you want to do:

| Action                     | When to use it                                                                                                                     |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| **Consolidate now**        | Process eligible sessions and update the library without waiting for the normal consolidation cooldown.                            |
| **Retry extraction**       | Retry one batch of failed conversations, including eligible jobs that ran out of attempts. Use a different chat so they stay idle. |
| **Retry all eligible (N)** | Retry multiple ready batches. Each failed job is attempted at most once per run.                                                   |
| **Retry consolidation**    | Retry a failed memory update without repeating extraction.                                                                         |

Retries use the current background models and skip the ordinary failure
delay. The panel explains if learning is paused, another job is active, or
a provider is still rate-limited. Sessions must still meet the
[idle and age limits](configuration.md#frequency-and-retention). A successful
extraction saves a recap for the next consolidation.

The recap count is the **total stored**, not the number waiting for
consolidation. **Queued** can appear just after a successful run if another
extraction finished after that run selected its inputs.

### Terminal keyboard controls

| Key                               | Action                                                                                |
| --------------------------------- | ------------------------------------------------------------------------------------- |
| `Tab` / `Shift+Tab`, or `←` / `→` | Switch Library, Activity and Settings outside text entry                              |
| `l`                               | Toggle learning for this conversation outside text entry                              |
| `/`, `Enter`                      | Enter a library search, then apply it; submit an empty query to clear                 |
| `1` / `2` / `3` / `4`             | Select a numbered filter. V1: All / Notes / Skills / Recaps. V2: All / Notes / Recaps |
| `n`, `Ctrl+S`                     | Write a note, then save it (`Ctrl+G` cancels text entry)                              |
| `↑` / `↓`, `Enter`, `Backspace`   | Select a library item, open it, then return to the list                               |
| `[` / `]`, `s`                    | Previous / next library or document page; open source conversation when shown         |
| `Enter` / `Space`                 | Toggle the selected setting or run the selected Settings action                       |
| `Home` / `End`                    | Jump to the first or last item, or the top or bottom of a document or Activity        |
| `PgUp` / `PgDn`                   | Scroll a page                                                                         |
| `r`                               | Refresh the current view or retry a failed connection                                 |
| `e` / `c` / `u`                   | Retry failed extraction / consolidation, or consolidate now, when offered in Activity |
| `a`                               | Retry all eligible extraction failures when offered in Activity                       |
| `p` / `s`                         | Open provider settings or an affected session when offered                            |
| `Esc`                             | Close the panel and return to the prompt                                              |

Tabs and controls also respond to left-clicks. Long content scrolls; the tabs
and keyboard hints stay visible in smaller terminals. While a change is being
applied, its control shows **Saving…** or **Starting…**. A lost connection keeps
the last known status visible and pauses controls until a refresh succeeds.

### Reset memory

Open **Settings → Reset memory**. On Desktop, expand the section and confirm.
In the terminal, press Enter once to arm it and again to confirm; moving the
selection cancels. Reset clears learned memory and notes in **both** stores.
See [what reset preserves](storage-and-privacy.md#editing-deleting-and-resetting).

## Pause learning or recall

Learning from a conversation and using existing memory are separate controls:

| Goal                                             | Control                                                                                                                                                                                                                |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Exclude this conversation from future extraction | Ask the agent to use `memory_mode` with `mode: "disabled"`. On OpenCode 2, turn off **Learn from this conversation**.                                                                                                  |
| Allow this conversation to be learned again      | Use `memory_mode` with `mode: "enabled"`, or turn **Learn from this conversation** back on. A session previously marked for external context needs your approval. If the host cannot prompt, use the OpenCode 2 panel. |
| Pause background learning globally               | Set the plugin option `generate_memories: false`. OpenCode 2 also has a runtime **Learn from sessions** toggle.                                                                                                        |
| Stop injecting and looking up existing memory    | Set `use_memories: false`. OpenCode 2 also has a runtime **Use memories** toggle.                                                                                                                                      |
| Stop both learning and recall                    | Set both `generate_memories` and `use_memories` to `false`.                                                                                                                                                            |

The two global panel toggles last until the server restarts. Use the
[configuration file](configuration.md) for persistent settings. Per-session
learning modes persist across restarts and apply to both memory writers.
A conversation first prompted while global learning is off starts with its
own learning mode disabled. Resuming global learning does not opt that
conversation in; turn **Learn from this conversation** back on or use
`memory_mode` to include it.

On OpenCode 2, pausing learning lets the current batch or consolidation
finish. It stops new batches from starting, including consolidation after an
extraction.

Disabling a session controls future extraction; it does not immediately erase
already consolidated information or hide existing memory from the conversation.
For data removal, see [Editing, deleting, and resetting](storage-and-privacy.md#editing-deleting-and-resetting).

## Tools the agent can use

You normally describe what you want rather than calling tools yourself.

| Tool              | Purpose                                                                                                                    |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `memory_read`     | Read a file in the selected memory workspace                                                                               |
| `memory_search`   | Search memory text, including time-scoped session recall                                                                   |
| `memory_list`     | List files and directories in memory                                                                                       |
| `memory_add_note` | Record something you explicitly asked to remember                                                                          |
| `memory_inspect`  | Inspect status, failures, recovery steps, and the latest retry outcome without changing memory                             |
| `memory_mode`     | Set a session's learning eligibility (`enabled`, `disabled`, or `polluted`)                                                |
| `memory_retry`    | Retry failed `extraction` or `consolidation` with current background models and return the outcome                         |
| `memory_reset`    | Clear learned memory in both versions after you approve it (OpenCode 1.x; on OpenCode 2 use **Reset memory** in the panel) |

The first four depend on `use_memories` and `dedicated_tools`; the maintenance
tools remain available. See [File-based access](configuration.md#file-based-access)
if you prefer ordinary file tools.

In ACP and other clients without the panel, ask the agent to run
`memory_inspect` to find the cause and available actions. After correcting
the issue, ask it to run `memory_retry` with `phase: "extraction"` or
`phase: "consolidation"`. The tool returns the outcome, and `memory_inspect`
also reports it. On OpenCode 2, `memory_retry` accepts `all: true` for extraction
when you request retries for all eligible conversations. Run these tools from
a different conversation so the affected sessions can stay idle.

If learning or recall seems stuck, start with [Troubleshooting](troubleshooting.md).
