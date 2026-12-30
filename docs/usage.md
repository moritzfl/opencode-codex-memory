# Using memory

[Documentation home](../README.md#start-here)

After [installation](../README.md#install), use OpenCode normally. The plugin
learns in the background. Use the Memory panel to browse it yourself, or ask
the agent to recall past work or save a note.

## What to expect after installation

Memory takes time to build:

1. A session becomes eligible for **extraction** after six hours of inactivity
   by default. Sessions older than ten days are skipped by default.
2. Extraction records useful information from eligible sessions. A conversation
   with nothing durable to retain can produce no memory.
3. **Consolidation** combines extracted records and explicit notes into the
   files used for recall. It normally has a six-hour cooldown.
4. Later model requests receive the updated summary automatically.

The pipeline runs during conversation activity, including when a turn
finishes. Passing the idle threshold makes a conversation eligible; it does
not start a timer. See [Configuration](configuration.md#frequency-and-retention)
to adjust the thresholds.

## Recall past work

Try asking:

- “What do you know about how I work?”
- “What was I working on in this repo last week?”
- “How did we fix the deployment issue last time?”

The agent receives a compact summary and can look up supporting files.
Memory is historical context; the agent is instructed to verify facts that
may have changed when verification is useful.

For a question such as “What did we decide last week?”, `memory_search` can
limit results to dated recaps and explicit notes. Undated documents such as
the handbook do not appear in a date-filtered search.

## Save or correct a note

Open **Library → New note**, enter up to 4,000 characters, and
save. Or say “Remember that I deploy this project with `make release`.” With
the default tools enabled, the agent saves a note using `memory_add_note`.
Either way, you can find it immediately, even before your first session has
been processed.

For a correction, be explicit: “Update your memory: we now use `bun test`, not
`npm test`, in this repo.” The correction is recorded as a note for the
consolidator. It does not rewrite the summary immediately.

Notes go to the [conversation's selected store](memory-versions.md#how-reading-and-learning-are-selected).

## Check progress

Ask “Check my memory status” to have the agent run **`memory_inspect`**. It
shows the current session's memory version, both pipelines' progress when
present, effective options, resolved storage paths, recent errors, and config
warnings. Checking status does not start learning.

## Memory panel

Open **`/memory-inspect`** or choose **Inspect memory** from the command
palette. The panel refreshes while open. Because memory is global, work from
another window can appear here too.

- **Desktop (OpenCode 2.6+):** Click **Memory** above the composer, or add the
  **Memory** tab from the side panel’s **+** menu. Narrow windows open Memory
  in its own view. Configure the plugin globally in `opencode.json(c)` on
  each server. For remote sessions, Desktop needs to support loading plugins
  from that server. The panel uses the conversation’s server, including for
  notes, settings and resets. **Inspect memory** from Home opens the current
  server’s global view.
- **Terminal:** A compact **Memory** indicator appears in the sidebar.
- **ACP and browser:** Ask the agent to use the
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

<details>
<summary>Desktop and terminal screenshots</summary>

**Desktop**

![OpenCode Desktop Memory library beside a CSV export conversation, showing its learning switch, saved notes, learned skills and session recaps.](screenshots/desktop-memory-panel.png)

**Terminal**

![OpenCode terminal Memory library showing a CSV export summary, saved notes, a learned skill and session recap, with search and navigation shortcuts.](screenshots/tui-memory-panel.png)

</details>

### Find something in the library

Choose **All**, **Notes**, or **Recaps** to browse; open **Memory summary**
for an overview. See [the version comparison](memory-versions.md#which-version-do-i-need)
if you're looking for the handbook or Skills filter.
Search matches text in published items without calling a model. It does not
search chat transcripts or unpublished extractions.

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
delay. The panel explains what is blocking retries, such as a busy job or a
conversation that has yet to go idle. A provider warning appears only when
all configured models for a phase are in backoff. Earlier provider errors
are listed with the retry queue. A successful extraction saves a recap for
the next consolidation. Sessions must still meet the
[idle and age limits](configuration.md#frequency-and-retention).

The recap count is the **total stored**, not the number waiting for
consolidation. **Queued** can appear just after a successful run if another
extraction finished after that run selected its inputs.

### Terminal keyboard controls

| Key                               | Action                                                                                |
| --------------------------------- | ------------------------------------------------------------------------------------- |
| `Tab` / `Shift+Tab`, or `←` / `→` | Switch Library, Activity and Settings outside text entry                              |
| `l`                               | Toggle learning for this conversation outside text entry                              |
| `/`, `Enter`                      | Enter a library search, then apply it; submit an empty query to clear                 |
| `1` / `2` / `3` / `4`             | Select a filter by its displayed number                                               |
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

| Tool              | Purpose                                                                                            |
| ----------------- | -------------------------------------------------------------------------------------------------- |
| `memory_read`     | Read a file in the selected memory workspace                                                       |
| `memory_search`   | Search memory text, including time-scoped session recall                                           |
| `memory_list`     | List files and directories in memory                                                               |
| `memory_add_note` | Record something you explicitly asked to remember                                                  |
| `memory_inspect`  | Inspect status, failures, recovery steps, and the latest retry outcome without changing memory     |
| `memory_mode`     | Set a session's learning eligibility (`enabled`, `disabled`, or `polluted`)                        |
| `memory_retry`    | Retry failed `extraction` or `consolidation` with current background models and return the outcome |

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
