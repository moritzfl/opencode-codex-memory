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

## Save or correct a note

Say “Remember that I deploy this project with `make release`.” With the default
tools enabled, the agent saves a small note using `memory_add_note`; the next
consolidation integrates it into memory. This is useful even before automatic
learning has processed your first session.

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

### Memory panel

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
- **ACP, browser, and OpenCode 1.x:** Use the [recovery tools](#tools-the-agent-can-use).

The panel opens to **Library**. In a conversation, **Learn from this
conversation** stays at the top of every view. Click its switch, or press
`l` in the terminal, to change just that conversation. The preference is
saved across restarts. If global learning is paused, the header says so.

- **Library:** Search the text of saved notes, learned skills and session
  recaps. Filter by kind or open the memory summary and, in Memory V1, the
  handbook. **Memory V2** keeps learned guidance in its summary. Its filters
  are **All**, **Notes** and **Recaps**. If that store already contains an older
  skill file, it remains readable in All and search as a **Saved skill file**.
  Open a result to read it; a note or recap can take you back to its
  source conversation. In Desktop sessions, **Add to draft** quotes the open
  item (the current page for long documents) without sending a message.
- **New note** saves a reminder or correction directly. It appears in Notes
  immediately; a later consolidation can fold it into the summary. Browsing
  doesn't call a model or change learning preferences. The library uses the
  conversation's selected memory version, or the configured default from Home.
- **Activity:** View progress, retry a failed extraction or consolidation,
  or choose **Consolidate now**. Desktop shows per-version progress, context
  usage and setup under **Details**; terminal shows them below the recovery
  actions. Status stays visible while you browse.
- **Settings:** Manage recall and learning for **all projects** or reset
  memory. The two global switches last until the server restarts.

After addressing an error, use **Retry extraction** to reprocess a batch of
eligible failed conversations, including ones that ran out of attempts.
You don't need to send another chat message. **Retry consolidation** retries
a failed memory update without running extraction. Both actions use the
current background models and show progress and the result in the panel.
When more than one batch is ready, **Retry all eligible (N)** processes it in
bounded batches. Each failed job is attempted at most once per run. The panel
separates conversations ready to retry from ones that still need to go idle.

Manual retries skip the usual failure delay. They still respect learning
preferences, session eligibility, work already running, and provider rate
limits. If a provider is still rate-limited, wait for the delay to end.
[Backup models](configuration.md#backup-models) can help on future runs.
Recovered recaps are saved for consolidation; **Consolidate now** can
publish them sooner.

The recap count is the **total stored**, not a count of unconsolidated sessions.
**Queued** can appear right after a successful consolidation if another
extraction finishes after the run's input snapshot. An activity or idle
event can start another run after the cooldown ends. A **retry** follows a
failed attempt and has its own delay. Extraction and consolidation have
separate status rows in the terminal, with errors under **Diagnostic details**.

Terminal keyboard controls:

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

The panel offers the [learning and recall controls](#pause-learning-or-recall)
below, plus **Consolidate now**. This processes eligible sessions and updates
memory without waiting for the usual consolidation cooldown. Learning must be
enabled, sessions must still meet the [idle and age limits](configuration.md#frequency-and-retention),
and retry limits still apply. The panel reports whether memory updated, had
nothing to consolidate, or is still waiting for a retry or provider limit.

**Reset memory** erases all learned memory and notes, like `memory_reset`.
On Desktop, expand **Reset memory** in **Settings** to find the button and confirmation.
In the terminal, press Enter once to arm it and again to confirm; moving the
selection cancels.
On OpenCode 2, reset is a panel-only action. Restoring learning for a
polluted session requires approval, even if learning was disabled in between.
On older hosts without plugin permission prompts, use the panel to restore it.

If Desktop shows **Memory unavailable**, choose **Try connection again**.
If it persists, see [Troubleshooting](troubleshooting.md).

## Pause learning or recall

Learning from a conversation and using existing memory are separate controls:

| Goal                                             | Control                                                                                                                                                                                                              |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Exclude this conversation from future extraction | Ask the agent to use `memory_mode` with `mode: "disabled"`. On OpenCode 2, turn off **Learn from this conversation**.                                                                                                |
| Allow this conversation to be learned again      | Use `memory_mode` with `mode: "enabled"`, or turn **Learn from this conversation** back on. Re-enabling a session excluded for external context needs your approval (OpenCode 1.x) or the panel toggle (OpenCode 2). |
| Pause background learning globally               | Set the plugin option `generate_memories: false`. OpenCode 2 also has a runtime **Learn from sessions** toggle.                                                                                                      |
| Stop injecting and looking up existing memory    | Set `use_memories: false`. OpenCode 2 also has a runtime **Use memories** toggle.                                                                                                                                    |
| Stop both learning and recall                    | Set both `generate_memories` and `use_memories` to `false`.                                                                                                                                                          |

The two global panel toggles last until the server restarts. Use the
[configuration file](configuration.md) for persistent settings. Per-session
learning modes persist across restarts and apply to both memory writers.
On OpenCode 2, pausing learning lets the current batch or consolidation finish.
It stops new batches from starting, including consolidation after an extraction.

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
