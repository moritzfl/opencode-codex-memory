# AGENTS.md

Guidance for agents working on `opencode-codex-memory`.

## What this is

A TypeScript port of codex's memory system, packaged as a standalone opencode
plugin. Read `ARCHITECTURE.md` before changing memory behavior — it explains the
design and the load-bearing workarounds (D1–D6).

## Staying aligned with codex

This plugin mirrors codex's Rust memory implementation. Alignment is tracked, not
assumed:

- `codex-map.yaml` — provenance map: each source file → its codex origin, plus the
  codex reference last checked (`codex_ref`) and its audit-note evidence.
- `scripts/check-codex-drift.ts` — reports moved/renamed upstream files and any
  changes to codex memory code since `codex_ref`.

The scheduled drift workflow opens or updates one `drift/codex-upstream` PR. On
drift, automation creates a reference commit only after an aligned rerun, changing
only `codex_ref`, `codex_ref_date`, and the standard three-line audit note. Aligned
detection never creates a commit. If the fixed branch already has a diff, publication
still creates a missing PR or updates the existing PR using the aligned report.
Branch updates fast-forward when strictly stale and otherwise rebase diverged
branches onto `origin/main`, preserving human/Copilot commits. Rebase conflicts
abort and fail with manual conflict-resolution instructions. Automation never
ports production code or auto-merges. Rebased branches use only a guarded
`--force-with-lease` for the captured old remote SHA; all other pushes are regular
fast-forwards. The PR contains upstream compare/report evidence.

Configured `COPILOT_BOT_TOKEN` is preflighted and used for publication, PR bodies,
maintenance, pushes, and dispatch; without it, these use `GITHUB_TOKEN`. The bot
uses a short-lived classic PAT (`repo`, `workflow`) because fine-grained PATs cannot
currently access a personal-user repository as an outside collaborator. `/agents` calls use only `COPILOT_AGENT_TOKEN`; without it, Agent Tasks are skipped.
Bot-authored fallback comments use the publication token.

CI dispatch runs only for a newly created PR or pushed reference update. Whenever
drift publication confirms a PR, Copilot assignment is attempted when the PAT is
configured. The full-head-SHA marker deduplicates successful requests for the same
head; earlier failures without a marker retry on later publication. Pull-request
classification and body-only edits do not themselves enter publication. See
`.github/AUTOMATION.md` for one-time setup and preview limitations.

Its classifier relabels actual files after edits: reference-only means only
`codex-map.yaml` changed; any other file, including tests/tooling, means implementation
included. This classifies diff contents, not whether upstream needs implementation work.
Copilot's findings live in the audit note; see `.github/AUTOMATION.md`.

Before changing anything in the memory pipeline:

1. Find the upstream source for the file in `codex-map.yaml`.
2. Run `CODEX_REPO=/path/to/codex node --experimental-strip-types scripts/check-codex-drift.ts`.
3. If it reports drift, read the upstream diff and either port it intentionally or
   record a deliberate divergence in that mapping's `note:`.
4. For a manual audit, bump `codex_ref` / `codex_ref_date` once re-audited and
   replace the map's audit note with at most three lines of memory-relevant findings.
   Keep lasting decisions in mapping notes and older audits in Git history.
   Automated reference updates are not manual audit approval.

Do not put alignment _status_ in prose (it rots). Facts live in `codex-map.yaml`;
this file only points at the procedure.

## Design invariant

Memory is **global**. Project/cwd separation exists only as a soft routing hint
inside `src/templates/consolidation.md` and the read-path prompt, mirroring codex.
Do not add schema-level, read-path, or job-level project partitioning unless codex
does it first. If you believe scoping is needed, confirm codex's current behavior
via the drift script before proposing structural changes.

## Conventions

- Dev commands: `bun install --frozen-lockfile`, `bun test`,
  `bun run typecheck`, `bun run format`, `bun run format:check`, `bun run build`,
  `bun run smoke`, `bun run contract`.
  Live host checks (need `.env` with `OPENCODE_LIVE_API_KEY` /
  `OPENCODE_LIVE_BASE_URL` / `OPENCODE_LIVE_MODEL`, XDG-sandboxed; never
  copy host OpenCode credentials): `bun run live:read`, `bun run live:e2e`.
- Store/DB tests use a temp root via `OPENCODE_CODEX_MEMORY_TEST_ROOT`.
- Templates in `src/templates/*.md` are ported from codex with deliberate
  platform adaptations (citation tags, memory-tool guidance, session metadata,
  placeholder inventory). **Never byte-copy them from codex.** Before syncing a
  template, read its mapping `note:` in `codex-map.yaml` and re-apply the listed
  adaptations; `tests/prompts.test.ts` fails on contract breaks.
- Every memory agent must use an allowlist: `"*": "deny"` first. The
  consolidator allows only the file tools it needs; the extractor is tool-less
  and receives its transcript inline. Never allow shell, network, task
  delegation, IDE, or MCP tools; that is the sandbox (D2), and
  `tests/v2-agents.test.ts` enforces it.
- OpenCode 2 is the only supported host. The server entry lives in `src/v2/`
  and reuses the shared pipeline through `src/v2/shim.ts`. User-facing controls:
  `docs/usage.md#memory-panel`. V2 agents are provisioned at runtime; V2 action
  names use `edit` for write/patch. `bun run contract` must pass on the
  server/TUI floor and on OpenCode 2.6+ for the Desktop GUI.
  The package `./tui` export is `src/tui.ts`, forwarding to `src/v2/tui.tsx`.
  `setup()` must only claim slots (Solid-scoped APIs like `keymap.layer` belong
  in slot components), the TUI bundle may import only `@opencode/plugin/tui` +
  `solid-js` + `@opentui/solid`, and `bun run build` compiles the JSX via
  `scripts/build-tui.ts`. Desktop uses the folder-based Psychoscript plugin in
  `src/v2/gui/` and the `./gui-experimental` export. The clients share
  `status-rpc.ts` and `library-rpc.ts` under `src/v2/`; terminal library state
  lives in `panel-library.ts`, while Desktop state lives in `gui/model.js`.

## Packaging & releases

- Runtime assets must ship inside `dist/`: `bun run build` compiles and copies
  `src/templates/` there. Anything the plugin reads via `import.meta.dirname`
  at runtime has to exist under `dist/` in the published package —
  `bun run smoke` loads the built entry the way opencode does and runs
  automatically at prepack, gating `npm pack`/`npm publish`.
- npm versions are immutable: fix a broken release by bumping the patch
  version, never by re-publishing.
- Exact npm pins stay fixed. For current OpenCode 2 update behavior, see
  [Updating the plugin](docs/troubleshooting.md#updating-the-plugin).
  To test a release before publishing, run `npm pack`, install the tarball
  into a scratch directory, and point an isolated config's `plugins` at that
  installed directory. No host cache edits are needed.

## Commit hygiene

- Do not add `Co-Authored-By` trailers. Keep messages concise and factual.
- Only commit/push when explicitly asked.
