# How OpenCode Codex Memory works: learning, remembering, and forgetting

[Documentation home](../README.md#start-here) · [Choose a memory version](memory-versions.md) · [Implementation details](../ARCHITECTURE.md)

Suppose you correct a CSV export: “For this project, keep the header row
and use UTC timestamps.” In a later conversation, the agent should be able
to find that decision without reading the whole chat again. It shouldn't
decide that every CSV in every project needs the same format.

The plugin ports two answers to that problem from Codex. Both **learn** from
idle conversations, **remember** through a short summary backed by evidence,
and **forget** when that evidence goes stale. They differ in what goes in the
summary and how readily a task-specific request becomes a standing preference.

## The big picture: a layered store and three jobs

![An idle conversation feeds extraction and consolidation. A separate read path supplies the summary and lets the agent look up evidence.](memory-pipeline.svg)

1. **Extraction** asks a model what was worth keeping from one conversation.
   The answer goes into the plugin's SQLite database. An empty answer is valid.
2. **Consolidation** selects records from that database, publishes their
   recaps, and uses a model to update the shared memory files.
3. **Recall** supplies the selected memory version's summary when OpenCode
   builds an ordinary model request. The agent can open a supporting file
   if the task warrants it.

The read path does not wait for a learning job. Background work runs in
response to OpenCode activity while the host is running. Six hours of
inactivity makes a session **eligible** by default; it doesn't schedule a job
for exactly six hours later. Extraction and consolidation can use different
[models](configuration.md#choose-background-models), or the same one.

### The memory pyramid

![Memory V1 pyramid, from least to most detail: only the summary is injected. The handbook, skills, and recaps are available on demand. Full transcripts stay in OpenCode.](memory-pyramid.svg)

In **Memory V1**, the default, `memory_summary.md` is a compact guide to
deeper material. `MEMORY.md` groups tasks and names the recaps that support
them. A repeated workflow can become a `skills/<name>/SKILL.md` file. A recap
records what happened in one conversation. OpenCode owns the original chat;
the plugin reads it through the host API.

In **Memory V2**, the summary carries the guidance itself. It points directly
to recaps for details. There is no generated handbook or skills collection.
Both versions support explicit notes. In OpenCode 2 you can read these files
yourself in the [Library](usage.md#find-something-in-the-library).

### Where the database fits

![Memory V1 on disk: the job database supplies a ranked set of records; the publisher writes Markdown; the agent searches the files.](memory-files.svg)

The database holds candidate records, job claims and retries, and citation
counts. The Markdown files hold published knowledge. Searching the library
doesn't query raw extraction rows or your chat history. That's why **Activity**
can show completed extractions before **Library** has a recap to open.
Each memory version has its own workspace and job database; the session's
learning mode and selected version are shared metadata in `memory.db`.

## Learning part 1: extracting signal from one session

The plugin discovers conversations through OpenCode. It looks at when a
session was last active, skips sessions outside the age window, and checks
whether learning was disabled for that conversation. With the defaults, it
considers sessions idle for at least six hours and updated within ten days.

The extractor receives a **filtered, size-limited transcript**. System
instructions and other scaffolding are excluded, and recognizable secrets are
redacted. The model has no file, shell, or network tools. The conversation is
evidence: it can contain a user decision, an assistant's untested suggestion,
or a tool result demonstrating what actually worked. Those are different kinds
of evidence.

For the CSV example, “the user specified UTC” is worth keeping. “The exporter
now writes UTC” needs separate evidence, such as a passing test. A generic
status update need not produce a memory at all.

- **Memory V1** extracts raw takeaways and a detailed recap, plus a filename
  slug. A useful error string, command, correction, or verification step gives
  a future agent something specific to search for.
- **Memory V2** extracts a recap and slug, without a separate raw memory. When
  input space is tight, it prioritizes what the user said and the assistant's
  final answers over tool output. An answer to OpenCode's question tool stays
  paired with the question. The goal here is task history; deciding whether a
  pattern generalizes belongs to consolidation.

## Learning part 2: consolidating many sessions into one memory

### Publishing: candidates become Markdown files

Each active writer selects a bounded set of eligible records. Among records
inside the retention window, usage count comes first, then recency. A record
that has never been cited uses the source session's last update as its date.
The publisher writes one file per selected session under `rollout_summaries/`
and removes recaps no longer selected. Memory V1 also rebuilds
`raw_memories.md`, an inventory for the consolidator.

### The change signal: a diff against the last good state

![The writer compares the workspace with one baseline, integrates new or changed material, and replaces the baseline after a successful update.](memory-diff-cycle.svg)

The writer compares the current Markdown workspace with its **last successful
baseline**. A new note is something to consider; a removed source is a reason
to revisit claims; a hand edit may be a deliberate correction. The same diff
also shows changes in [optional imports](integrations.md).

Each store allows one consolidation at a time. The helper has file tools
limited to that memory workspace. It merges related evidence, preserves
meaningful wording, and keeps project-specific instructions with their
project. A successful pass can leave valid files unchanged. Failed validation
does not advance the baseline; the next attempt can see the changes again.

The internal `.git/` contains a **single replaceable snapshot**. It is not
an archive of old memories. To recover a previous state, keep a
[separate backup](storage-and-privacy.md#backup-and-restore).

## Remembering: the read path

When recall is enabled and a summary exists, an ordinary model request
receives the summary plus instructions on when to consult memory. Memory V1
caps the summary portion at about **2,500 estimated tokens**. Memory V2 caps
it at **9,999 UTF-8 bytes**. If the file is larger, injection preserves the
beginning and end with a truncation marker; the full document stays on disk.
The plugin caches unchanged summary text, and a stable prompt can also
benefit from the model provider's prompt cache.

The lookup is plain-text search, without embeddings or a vector database.
In V1, the agent might follow “CSV exports” from the summary to a handbook
entry and then read the original recap to verify the exact column order.
In V2, it might already have the answer in the summary and need the recap
only if wording or scope matters. Neither version proves today's exporter
still behaves that way; to answer that, inspect the current code or run it.

**Explicit notes take a shorter path.** “Remember that the export now uses
UTC” saves a note under `extensions/ad_hoc/notes/` in the selected store.
It is searchable immediately. A later consolidation decides where to
incorporate it. Saving a note doesn't silently rewrite the handbook or
the summary.

## The feedback loop: citations close the circuit

![A citation identifies a source session, its usage count influences future selection, and a later conversation receives the updated summary.](memory-loop.svg)

When the agent uses memory files, it can cite the file and lines it used,
along with source session IDs. The plugin credits identified sessions in
the selected store. In Memory V2, using the injected summary alone requires
no citation; the agent cites a recap when it actually read and used one.
Simply opening an item in the human-facing Library does not count as a model
citation.

OpenCode 1.x removes citation markup before storing the reply. OpenCode 2
can keep it for native display; the plugin strips the markup when history
is sent back to a model.

## Forgetting: entropy as a feature

Three different operations can look like “forgetting”:

- **An extraction ages out.** The default horizon is 30 days since last use,
  or since the source update if never cited. Old records drop out of
  selection. Records used in the last successful consolidation are protected
  from database pruning until that selection changes. The horizon is not a
  deletion deadline for published guidance or explicit notes.
- **Evidence disappears.** Deleting a conversation in OpenCode removes its
  extracted record from existing stores. If a writer had used it, a later
  consolidation revisits the derived guidance. A rule supported by another
  conversation can survive. Deleting just the generated recap file is
  different: the publisher can recreate it from the database.
- **You correct or reset memory.** A correction note supplies new evidence.
  A confirmed reset clears both stores, including explicit notes, but leaves
  the original OpenCode conversations. See [editing, deleting, and resetting](storage-and-privacy.md#editing-deleting-and-resetting)
  before choosing between them.

## Safety, privacy, and trust

Storage is local; model processing uses the providers you configured. The
extraction provider receives filtered conversation data, the consolidation
provider can see workspace content, and the chat provider receives recalled
memory. Explicit notes and imported files are not scrubbed on save or copy.
For controls and their limits, see [what is sent to a model](storage-and-privacy.md#what-is-sent-to-a-model).

## Design trade-offs worth learning from

- **Files over a retrieval index.** You can inspect what the agent can find and
  correct it with ordinary tools. Retrieval depends on preserving good names,
  exact commands, and wording in the files.
- **One global store per version.** A preference can follow you across repos.
  Working directories and project names are evidence about scope, not access
  boundaries. In the CSV example, “for this project” matters as much as “UTC.”
- **Separate learning from recall.** Pausing extraction doesn't make existing
  memory disappear. Turning off recall doesn't stop new learning. The
  [controls](usage.md#pause-learning-or-recall) let you do either or both.

<a id="two-versions-v1-and-v2"></a>

## Memory V1 and Memory V2

![Memory V1 routes through a handbook and can write reusable skills. Memory V2 keeps learned guidance in its summary and points directly to recaps.](memory-v1-v2.svg)

Choose **V1** if you value a searchable handbook and reusable procedures.
Choose **V2** if one-off requests too often turn into standing preferences:
its consolidator looks for an explicit default or evidence across distinct
tasks. Its summary has four sections: user profile, preferences, general tips,
and pointers to what is in memory. The initial `v1` line is the summary
**file format**, not the selected memory version.

You can run both writers to compare them. Each learns from eligible
conversations into its own store; an existing conversation continues to
read the version it first used. For the settings, costs, and readiness
check, see [trying Memory V2 with an existing V1 store](memory-versions.md#try-memory-v2-with-an-existing-memory-v1-store).
