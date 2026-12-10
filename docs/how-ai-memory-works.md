# How OpenCode Codex Memory works: learning, remembering, and forgetting

[Documentation home](../README.md#start-here) · [Compare memory versions](memory-versions.md#which-version-do-i-need) · [Implementation details](../ARCHITECTURE.md)

Suppose you correct a CSV export: “For this project, keep the header row
and use UTC timestamps.” In a later conversation, the agent should be able
to find that decision without reading the whole chat again. It shouldn't
decide that every CSV in every project needs the same format.

The plugin **learns** from idle conversations, **remembers** through a short
summary backed by evidence, and **forgets** when that evidence goes stale.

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

### Summary and supporting files

![Memory V1 pyramid, from least to most detail: only the summary is injected. The handbook, skills, and recaps are available on demand. Full transcripts stay in OpenCode.](memory-pyramid.svg)

Only `memory_summary.md` is supplied automatically. The agent opens
supporting files on demand. A recap records what happened in one conversation;
the original chat stays in OpenCode. The diagram shows the default layout.
See the [version comparison](memory-versions.md#which-version-do-i-need)
for how the supporting files differ.

The database holds candidate records, job claims and retries, and citation
counts. The Markdown files hold published knowledge. Searching the library
doesn't query raw extraction rows or your chat history. That's why **Activity**
can show completed extractions before **Library** has a recap to open.
See [Where your data lives](storage-and-privacy.md#where-your-data-lives)
for the files and databases.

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

A useful error string, command, correction, or verification step gives a
future agent something specific to search for. The extractor records task
history; consolidation decides which lessons apply more broadly.

## Learning part 2: consolidating many sessions into one memory

### Publishing: candidates become Markdown files

Each active writer selects a bounded set of eligible records. Among records
inside the retention window, usage count comes first, then recency. A record
that has never been cited uses the source session's last update as its date.
The publisher writes one file per selected session under `rollout_summaries/`
and removes recaps no longer selected.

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

When recall is enabled, model requests receive a bounded copy of the
summary and instructions on when to consult memory. The full file stays on disk.
The plugin caches unchanged summaries; stable text can also benefit from the
model provider's prompt cache.

The agent can use plain-text search, without embeddings or a vector database.
It might open a recap to verify the exact column order from our CSV example.
The recap is historical evidence; to see what the exporter does today, inspect
the current code or run it.

**Explicit notes take a shorter path.** “Remember that the export now uses
UTC” saves a note under `extensions/ad_hoc/notes/` in the selected store.
It is searchable immediately. A later consolidation decides where to
incorporate it. Saving a note doesn't silently rewrite the handbook or
the summary.

## The feedback loop: citations close the circuit

![A citation identifies a source session, its usage count influences future selection, and a later conversation receives the updated summary.](memory-loop.svg)

When the agent uses memory files, it can cite the file and lines it used,
along with source session IDs. The plugin credits identified sessions in
the selected store. Opening an item in the Library does not count as a
model citation.

OpenCode keeps citation markup for native display. The plugin strips it
when history is sent back to a model.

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
<a id="memory-v1-and-memory-v2"></a>

[Compare Memory V1 and V2](memory-versions.md#which-version-do-i-need) for
the different layouts and how to switch.
