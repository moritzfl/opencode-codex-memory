# Architecture

`opencode-codex-memory` is a TypeScript port of codex's memory system, packaged as a
standalone opencode plugin (no core changes, no MCP server, no separate process).
This document explains _how the system is shaped and why_, and how to keep it
aligned with upstream codex over time.

For installation, configuration, and daily use, start with the
[user documentation](./README.md#start-here). **OpenCode 1.x/2.x** below names
the host API generation; **Memory V1/V2** names the learning implementation
selected by the plugin's `version` option.

OpenCode 2.4.4 is the minimum OpenCode 2 host. The session-metadata routing
state, VCS branch hints, and provider service-tier option are available there.

For the conceptual tour — learning, remembering, forgetting, and the trade-offs
behind each — see
[How OpenCode Codex Memory works](./docs/how-ai-memory-works.md).

---

## Staying aligned with codex

The port tracks codex's Rust memory implementation. Alignment is maintained with
two artifacts, not with prose in this file (prose rots — codex already moved
`memories/read/` into `ext/memories/` once):

- **`codex-map.yaml`** — the provenance map. For each source file: which codex
  file it came from, plus the codex commit last audited (`codex_ref`) and the
  set of upstream paths to watch.
- **`scripts/check-codex-drift.sh`** — run it against a local codex checkout to
  see (1) whether any mapped codex file was moved/renamed and (2) what changed in
  codex memory code since `codex_ref`.

```bash
CODEX_REPO=/path/to/codex ./scripts/check-codex-drift.sh
# exit 0 = aligned, 1 = drift (review + port + bump codex_ref), 2 = setup error
```

**Maintenance loop when touching memory behavior:**

1. Read `codex-map.yaml` to find the upstream source for the file you're editing.
2. Run the drift script. If upstream changed, read the diff and port
   intentionally, or record a deliberate divergence in the mapping `note:`.
3. Bump `codex_ref` / `codex_ref_date` once re-audited.

**Design invariant:** memory is **global**. Project/cwd separation exists only as
a soft routing hint inside `consolidation.md` (and the read-path prompt), mirroring
codex exactly. Do **not** add schema-level, read-path, or job-level project
partitioning unless codex does it first.

---

## Architecture overview

```
opencode-codex-memory plugin

READ PATH (per conversation)
  host request → selected store → memory_summary.md + read-path instructions
    Memory V1: ~2,500 estimated tokens of summary; route to handbook, recaps, skills
    Memory V2: 9,999 UTF-8 bytes of summary; route directly to recaps
  optional tools: memory_read, memory_search, memory_list, memory_add_note
  controls: memory_inspect, memory_mode, memory_retry
    reset: memory_reset on OpenCode 1.x; a confirmed panel action on OpenCode 2
  citations → source-session usage counts in the conversation's selected store

WRITE PATH
  conversation activity / idle → discover eligible sessions
  Phase 1: load transcript via host API → filter, redact and bound input → extract
    Memory V1: raw memory + recap; Memory V2: recap only → writer's job DB
  Phase 2: acquire per-store lease (normally a 6h cooldown; no periodic timer)
    publish selected recaps → sync configured imports → diff workspace against baseline
    → consolidate → validate artifacts → replace single baseline → invalidate summary cache

STORAGE
  <home>/memory.db                         V1 outputs/jobs + shared session metadata
  <home>/memory_v2.db                      V2 outputs/jobs + consolidation progress
  <home>/memories/                         MEMORY.md, memory_summary.md, raw_memories.md,
                                           rollout_summaries/, extensions/, skills/, .git/
  <home>/memories_v2/                      summary, recaps, extensions, baseline; no generated handbook or skills
  default <home>                           OpenCode data dir (follows XDG_DATA_HOME)
  pin                                      plugin option `home`, else OPENCODE_CODEX_MEMORY_HOME
                                           (does not follow OpenCode data dir / XDG)
  test only                                OPENCODE_CODEX_MEMORY_TEST_ROOT (wins over pins)
  opencode session data                    never read from disk — transcripts and
                                           discovery go through the plugin API (D4)
```

On OpenCode 1.x, `experimental.chat.system.transform` injects memory and
`experimental.text.complete` normally strips XML citations before persistence.
Message transforms and part updates cover older hosts and stored history.
OpenCode 2 uses the `context` hook for injection and supports visible fenced
citations (see [discovery and citation handling](#opencode-2-discovery-and-citation-handling)).

Source layout: `src/` holds the pipeline (`source`, `citation`, `db`, `store`,
`capture`, `phase1`, `phase2`, `workspace`, `git-baseline`, `redact`, `token`,
`llm`, `rollout-input`, `reasoning-variant`, `ratelimit`, `paths`, `path-guard`, `host-client`,
`lifecycle`, `options`, `diagnostics`, `agent-health`) plus external-agent exchange
(`codex-interop`, `claude-import`) and `src/templates/`; `tools/` holds the
model-facing tools (`memory.ts`, `control.ts`). The OpenCode 2 host adapter lives in
`src/v2/` (shim, plugin, agents, Desktop and terminal clients). OpenCode 2 defaults
plugin tools into Code Mode; memory tools set `codemode: false` so the names in
the read-path prompt stay on the native tool list. User-facing
[panel controls](docs/usage.md#memory-panel) are covered in the usage guide. Per-file upstream
provenance lives in `codex-map.yaml`.

**Versioned memory:** `version: "v2"` selects `memories_v2/` + `memory_v2.db`,
recap-only extraction, summary-only consolidation, and a recap-oriented read path. Default is V1.
`dual_write: true` runs both writers through shared `src/pipeline.ts`, regardless
of the read default. Node `AsyncLocalStorage` binds each asynchronous operation
to its version; independent DB handles, phase-1 throttles, phase-2 guards and
abort scopes prevent namespace mixing. Provider-capacity backoff remains shared
when both writers use the same model.

`memory_session_meta` stays on `memory.db` (shared catalog). The same DB stores
`memory_session_versions`: the first prompt normally stamps the read version;
injection, retrieval, saving notes, and citation accounting use the same stamp.
Codex stores this in thread-extension state;
the plugin persists it because plugin reloads do not end OpenCode conversations.
Status reads peek without stamping. Reset preserves these routing stamps and
session modes while clearing both workspaces, outputs, jobs, citation dedupe,
and readiness progress; active DB handles remain open.

`src/migration.ts` reports the maximum distinct-session count from one successful
V2 consolidation. Readiness also requires a currently valid V2 summary and
defaults to 20 sessions. Inspect and the OpenCode-2 status RPC report it; version
switching is explicit and affects new sessions. The V2 prompt remains one
cache-stable string (D1); Codex's 8.9k fragment split is skipped.
Readiness diagnostics distinguish summary read/validation failures from missing
progress and include V2 UTF-8 summary bytes on disk and in the bounded injection.
V2 size is enforced at injection (9,999 UTF-8 bytes including the head/tail
truncation marker), so oversized structurally valid artifacts do not stall
consolidation or readiness. The full summary remains on disk for retrieval.
Inspect reports each writer's
consolidation error and retry time independently of the session's read version.

### OpenCode 2 memory panel

Desktop (`src/v2/gui.tsx`) and terminal (`src/v2/tui.tsx`) share status and
library RPC contracts. `src/v2/library.ts` lists published notes, recaps,
skill entry files, and the version's reference documents. It reads pages
from the filesystem; clients cannot browse arbitrary paths through this API.
`src/v2/panel-library.ts` holds the search, paging, note, and selection state.

Status, search and document reads **peek** at the conversation's version
without stamping it. Saving a note uses the same store and note format as
`memory_add_note` and stamps a conversation on first use. Home has no session
ID and follows the configured default. Requests include the expected version
so a stale view cannot save into a newly selected store. `dual_write` governs
the background writers, not the library. See [panel controls](docs/usage.md#memory-panel).

---

## Design decisions & workarounds

These explain why the code diverges from a naive port. They are the load-bearing
constraints — read before changing the corresponding subsystem.

### D1 — Prompt cache stability (`src/source.ts`)

OpenCode 1's `experimental.chat.system.transform` has no epoch-aware injection;
the system prompt is rebuilt each turn, and codex's V2 `SystemContext.Source` is
not exposed to plugins. **Workaround:** append the _same byte-identical string_
every turn.

OpenCode 2 now exposes keyed session instruction entries and per-source
instruction metadata, so an epoch-aware mechanism exists. The plugin still does
not use it for the memory summary: an entry appends every changed full value
until an epoch, which is wrong for a summary rewritten after each consolidation.
The stable system append below remains the better fit; the entry API is only a
candidate for static guidance, not mutable memory.

opencode pre-joins everything of its own (agent/provider prompt, environment,
AGENTS.md, MCP instructions, skills, user system) into a single `system[0]`
before calling the hook, then keeps at most two entries: appending one string
leaves `[base, memory]` untouched, and two or more are collapsed into
`[base, rest.join("\n")]` (`session/llm/request.ts`). Its provider transform
puts cache breakpoints on the first two system messages
(`provider/transform.ts`, `.slice(0, 2)`). The stable memory block therefore
gets its own cache segment: changing memory invalidates that segment without
invalidating opencode's base prompt. The plugin caches the summary in process
memory keyed by summary path, stats it each turn, and re-reads only after an external edit
changes its mtime, size, or inode, or Phase 2 explicitly invalidates the cache. Sessionless
invocations of the same hook (used by opencode while generating agent
definitions) are ignored, as is a symlinked memory root or summary file.
OpenCode's hidden `title` agent reuses the real conversation `sessionID` and
the hook does not receive `agent`, so title-generation is skipped by sniffing
the title prompt already present in `system[]`.

Cache and host limitations:

- If opencode's own prompt prefix shifts (date, skills, MCP tool set), the
  prefix cache misses — same as any plugin hook.
- On OpenAI-OAuth providers opencode sends **no system messages at all**; the
  whole array is joined into the request's `instructions` field
  (`request.ts`), so no system cache breakpoints exist and D1 buys nothing
  there. Injection itself is unaffected — only the caching benefit is.
- Another plugin appending a _volatile_ string triggers the collapse and shares
  one cache segment with ours, invalidating it whenever that plugin's text
  changes. Plugin order is deterministic, so a stable co-tenant is harmless.
- Title-generation skip sniffs OpenCode's default `title` agent prompt. A
  rewritten title prompt (user override or upstream edit) would receive memory
  again until the marker is updated. The hook still has no `agent` field.

### D2 — Consolidation subagent sandboxing (`opencode.json`)

codex uses Seatbelt to block network access; opencode has no process sandbox.
**Workaround:** every shipped memory subagent starts with `"*": "deny"` and
allowlists only the built-in opencode file tools it needs. The consolidator
(`memorize`) gets `read`/`edit`/`write`/`glob`/`grep`; the extractor
(`memorize-extract`) gets only `StructuredOutput` — opencode delivers
json_schema output through a forced call to that synthetic capture tool
(`toolChoice: required`), and it has no filesystem/shell/network capability, so
the extractor stays effectively tool-less: the transcript arrives inline and a
poisoned transcript still cannot induce file reads or any side effect. This also
blocks IDE and MCP tools that could otherwise bypass a narrower `bash` deny.
Tool-permission-level, not process-level — accepted trade-off.

Helper-session `directory` (`resolveSubSessionDirectory` in `src/llm.ts`)
differs by host:

- **V1:** the memory workspace, not the user's project. OpenCode treats that
  path as the session project boundary (`containsPath` /
  `external_directory`): in-bounds file tools freely touch the memory root
  only. Paths under the user's real project are outside that boundary and hit
  `external_directory`, which the wildcard deny blocks. Per-helper session
  rules restrict external access to that job's single memory root, overriding
  the agent's grants for both roots when dual-write is configured.
- **OpenCode2:** V2 agents are location-scoped, so helpers spawn in the
  active plugin location (`setSubSessionDirectory`). Session boundary is the
  project; path permissions scope `read`/`edit` + `external_directory` to the
  memory workspace. OpenCode 2 asserts a session-relative resource when the
  target is inside the session or project directory, so the helper session
  also allows that posix-relative form of its one root. When the helper runs
  at or inside the root, relative grants exclude normalized traversal above
  that root and absolute paths outside it. `external_directory` grants remain
  absolute. Memory remains global. `glob`/`grep` permissions match
  search patterns, so V2
  wraps their built-in executors to validate paths against the helper's one
  session-granted memory root, defaulting relative searches to that root.
  Helper creation supplies session-scoped deny-first rules that narrow access
  to that job's one root before any agentic prompt.

Either way the consolidator is memory-root-scoped without Seatbelt — residual
is still tool-permission-level (not process-level), not "can edit the
originating repo."

`injectAgentDefinitions` still appends
`external_directory: { "<memory root>/*": "allow" }` as a belt-and-suspenders
grant (homedir/env-dependent path; covers edge cases if a tool path is
classified external). The extractor gets no grant — inline transcript only.

### D3 — LLM calls for extraction/consolidation (`src/llm.ts`)

On OpenCode 1.x the plugin SDK exposes no direct model-call API.
Both phases spawn sub-agent sessions via OpenCode's HTTP API
(`session.create` + `session.prompt`), reusing opencode's auth/provider/usage
stack with zero credentials in the plugin. This is close to codex's model — codex
also spawns a configured model client for extraction. Reasoning pins stay Codex
`low`/`medium` when the model lists them; otherwise `src/reasoning-variant.ts`
picks the nearest OpenCode effort (host-only — Codex does not need this).

OpenCode 2 extraction uses the tool-less `generate.text` API instead of a
helper session. That API accepts one prompt, without a separate system role or
structured-output schema. The V2 shim prepends extraction instructions, then
appends a task reminder and the requested memory-version schema after the
historical transcript. Shared extraction parsing and validation check the JSON
reply. A missing final brace can be repaired when all required fields are
present; other invalid JSON gets one shorter-recap attempt within the same
time budget. Consolidation still uses a sandboxed helper session.

OpenCode 2 extraction retries only exact host model-selection-unavailable errors
and the OpenCode 2.1+ "Location plugins did not finish activating" timeout
before inference, with eight cancellable backoffs totaling 45.75 seconds
for asynchronous provider registration. Persistent absence still fails that
model, moving on to any configured fallback model;
transport, authorization, variant and provider-generation errors are not replayed.
Readiness waits and recovery appear in memory_inspect diagnostics. V1 is unchanged.

#### Background model selection

Explicit plugin options (`extract_model` / `consolidation_model`) take precedence.
For consolidation the plugin next tries the host's configured `model`, then
leaves model selection to the helper session. For extraction on OpenCode 1.x
it tries an explicitly configured `small_model`, then the helper's default.
On OpenCode 2, extraction calls `generate.text` without a model reference
when `extract_model` is unset; it does not select a helper agent.

On OpenCode 2, a plugin option may list comma-separated fallbacks (a plugin
addition; Codex takes one model per phase). OpenCode 1.x keeps only the first
entry: its host retries quota errors for about 70 seconds per attempt before
the plugin sees them. `withModelFallback` in `src/llm.ts` tries them in
order, each with a fresh request (a fresh helper session on session-based paths). Failures move to the next model
except cancellation, timeout, and a failed consolidator shutdown; that last
case keeps the single-writer guarantee. Fallbacks share the job's time
budget. A quota failure starts that model's one-hour backoff, so later jobs
skip it, and a phase is gated only when every model in its chain is backed
off. The first non-quota failure decides the job's error. The quota
classification, which keeps a stage-1 job pending without spending a retry,
survives only when every attempted model ran out of quota.

OpenCode 2 has no general-purpose small-model field: its legacy `small_model`
config maps to the title agent. Configure `extract_model` explicitly to use a
specific model for memory.

Reasoning effort selects `low` for extraction and `medium` for consolidation
when listed. Otherwise the nearest effort on
`none < minimal < low < medium < high < xhigh < max` is used, with ties going
higher. No listed effort variants means no pin.

OpenCode 2.4.4 forwards unknown request-option keys to the selected provider.
The plugin's `consolidation_service_tier` sets `serviceTier` on the `memorize`
helper only; the provider ignores tiers it does not support. The option is unset
by default, so the host/provider default remains in effect.

### D4 — Retroactive transcript & session access (`src/capture.ts`)

Phase 1 needs past transcripts and a cross-project session listing; the live
message hook only sees current messages. **Approach: official API only —
`opencode.db` is never read.** Everything goes through the plugin's
authenticated client (`input.client`), which shares auth with the host:

- Transcripts: `session.messages` — the same surface opencode's own UI renders
  history from; the session-scoped route resolves the right instance even for
  sessions from other projects. Errors propagate so the job fails and retries.
  A first-time empty transcript finalizes as no-output; an empty transcript for
  a session with an existing extraction retries instead of deleting that row.
- Discovery: `GET /experimental/session?roots=true` (`Session.listGlobal`) —
  one call across all projects. The V1 plugin client has no `experimental`
  namespace, so the call goes through the host client's hey-api transport
  (`client._client.get`) which already carries baseUrl + auth. The SDK also
  auto-injects `directory` on GETs (project scope); we pass `directory=""` so
  the handler runs listGlobal without a directory filter — required because
  memory is global. Fail-safe: any error skips the pass and never finalizes a
  job. The pass is also rate-limited (30s min interval). Helper-session
  cleanup after reload uses a title-filtered, cursor-paginated host-wide list
  so memory-root extract/consolidate sessions are visible even beyond the
  first page (project-scoped `session.list` cannot see them).

OpenCode 1.x discovery depends on an experimental route rather than reading
`opencode.db`. The only databases the plugin opens are its own `memory.db`
and `memory_v2.db` (D5).

#### OpenCode 2 discovery and citation handling

The OpenCode 2 adapter prefers the host context's global `session.list`.
When that API is absent, it tries the registered local service. Service
readiness uses `/api/info`, falling back to legacy `/api/status` and
`/api/health` only when a route returns 404.
A separate IDE `serve --port 0` process can use a healthy loopback service
even when its PID differs from the service registration. A non-loopback PID
mismatch is refused. When neither listing source is available, the adapter
uses conversations observed by this process. Inspection reports the source
(`context`, `service`, or `observed`) and a warning for limited discovery.
Existing summary injection still works.

OpenCode 2 can retain citation markup in persisted replies for native UI
rendering. The adapter strips it before subsequent model calls, rather than
relying on OpenCode 1.x's pre-persistence text-completion hook. Status reports
service unavailability instead of presenting a stale idle state; successful
consolidation timestamps are kept separate from failed attempts.

### D5 — Separate plugin DB (`src/db.ts`)

Each memory writer has a plugin-owned SQLite database with its own jobs and
outputs. On OpenCode 2, session routing state (version, mode, pollution) lives
in host session metadata, with the `memory.db` rows kept as a synchronous
mirror for the V1 host and non-awaiting pipeline paths. Session metadata follows
forks automatically. Neither adapter opens OpenCode's conversation database
(see D4).

### D6 — External-agent import via extensions

Default-off exchange with foreign agent memory stores, built on the generic
extensions contract instead of a second memory root. Both this plugin and
Codex already render extension prompt blocks into their consolidation prompt
whenever `extensions/` exists and instruct the consolidator to read every
extension's `instructions.md` — so sharing is pure content, no read-path or
schema change.

#### Codex CLI (`src/codex-interop.ts`)

Two-way exchange of _consolidated_ global memory:

Imports run for each active writer; only the configured read version exports. A Memory V2 writer receives the same
byte copies under `memories_v2/extensions/` and is instructed to fold them
into `memory_summary.md` rather than create a handbook. Dual-write runs the
copy in both workspaces. Claude import below works the same way.

- **Import** (`codex_interop.import`): inside each claimed phase-2 job —
  after the baseline, before the diff capture — Codex's consolidated
  artifacts are byte-compared and copied into
  `extensions/codex_import/resources/codex/`, so imported changes are
  consolidated in the same run (codex `memory_import.rs` orders
  prepare-workspace-then-copy the same way). The source root comes from
  `$CODEX_HOME/config.toml` `[memories] version`; unset mirrors Codex's
  fresh-profile signal (`memories/` exists → v1, else `memories_v2/` exists →
  v2, else v1; `dual_write = false` keeps v1). v1
  copies `MEMORY.md` and `memory_summary.md`. v2 copies `memory_summary.md`
  only; a leftover `memories/` handbook is not the live store. Profile,
  project, and session config layers are not merged. Source-gone on that
  selected root deletes the copies so the workspace diff carries the
  forgetting signal. A missing selected root is not a deletion signal.
- **Export** (`codex_interop.export`): after a successful phase 2, our
  validated artifacts are copied into
  `<selected-root>/extensions/opencode_import/resources/opencode/` with an
  instructions.md written for that store's consolidator. A Memory V2 writer
  exports a valid summary only. Instructions tell a Memory V2 receiver to
  fold claims into `memory_summary.md` and not to create `MEMORY.md`.
  Strictly additive: never bootstraps Codex's workspace, never
  touches Codex's state DB — Codex discovers the files through its own
  workspace diff.
- **Echo guard**: both instructions files require a provenance tag
  (`[from codex]` / `[from opencode]`) and forbid re-importing content
  carrying the other side's tag; foreign metadata (thread UUIDs vs `ses_*`
  ids, citation formats) must never be reinterpreted. This is deliberately
  instruction-level, like every content rule in both memory systems. A
  code-level line filter at the sync boundary was tried and rejected: line
  granularity strips the very line that carries the provenance marker while
  leaving the rest of a multi-line entry behind as unattributable fragments —
  worst for entries whose origin memory has since been deleted, which become
  uninterpretable remnants. Only the consolidator can delimit semantic units,
  so it must see the tags, not their absence. Untagged leakage degrades to
  duplication, never to unsafe behavior (the consolidator's tool allowlist is
  the safety boundary, D2).
- Overlapping Codex/plugin memory roots fail closed.

#### Claude Code (`src/claude-import.ts`)

One-way port of codex's Claude memory importer
(`external-agent-migration` `memory.rs` + `memory_import.rs`), continuous on
phase 2 instead of a migration UI:

- Reads `~/.claude/projects/<key>/memory/**/*.md` (optional `claude_home` /
  `projects` allowlist).
- Resolves `cwd` from newest project `*.jsonl` with an absolute existing cwd
  (codex `project_cwd_from_sessions`); no-cwd projects are skipped.
- Whole-project replace into
  `extensions/external_agent_import/resources/<key>/` plus `scope.json`
  (`{ "cwd": "..." }`) and codex-aligned `instructions.md`.
- Source gone / dropped from allowlist → remove resources (forgetting signal).
- Unreachable Claude home is a no-op, never a mass-delete.
- Same extension name and layout as Codex, so a consolidator trained on either
  system can merge the files. No write-back to Claude; no second memory root.

Resource files for both importers are nested and untimestamped, so
extension-resource pruning never touches them.

The alternative — mounting a foreign workspace as a second, read-only memory
root — was rejected: it would need source-aware tools, a split summary
budget, and read-path changes, and it would strain the "memory is global, one
root" invariant. The extension approach is pure content.

---

## Known gaps vs codex (accepted trade-offs)

| Concern                        | OpenCode adaptation and limits                                                                                                                                                                                                                                                                            |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sandboxing                     | Deny-first tool permissions replace Codex's process sandbox. The helper is limited to one memory workspace, including on OpenCode 2 where its session runs in the project location (D2).                                                                                                                  |
| Injection                      | Stable text through host hooks keeps recall cacheable (D1). Memory V1 estimates tokens at four characters each; Memory V2 enforces its UTF-8 byte limit directly.                                                                                                                                         |
| Host APIs                      | The adapters use host model calls and session APIs instead of reading rollout files or the OpenCode database (D3–D5). Both contracts are exercised in CI.                                                                                                                                                 |
| Git baseline                   | `isomorphic-git` maintains a single baseline without a Git executable. Each replacement drops the previous snapshot; concurrent note edits remain visible to the next diff.                                                                                                                               |
| Capacity                       | Without live provider rate-limit data, the plugin backs off for an hour after a capacity error, per model or phase default. A phase waits only if its whole chain is backed off. Capacity failures do not spend extraction retries. OpenCode Console/Go usage limits are not provider rate-limit windows. |
| Reload and multiple locations  | All live locations in one process share a home and configuration. Closing the last one drains work. Cancellation releases jobs without normal failure backoff; a helper whose shutdown cannot be confirmed can hold its lease until expiry.                                                               |
| Version selection              | A persisted session stamp replaces Codex's thread-extension runtime state. On OpenCode 2 it lives in host session metadata (fork-inherited), mirrored into SQLite; V1 uses the SQLite row directly. A resumed conversation retains its store after plugin reload.                                         |
| External context               | Web and MCP tool calls are observable. A direct `fetch()` inside OpenCode 2 Code Mode does not emit a tool event, so `disable_on_external_context` cannot detect it.                                                                                                                                      |
| Extraction provider visibility | OpenCode 2 prefers the registered service's cancellable `generate.text`; it resolves providers globally. The adapter uses location-context generation when the service API is unavailable.                                                                                                                |
