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
  codex commit last audited (`codex_ref`).
- `scripts/check-codex-drift.sh` — reports moved/renamed upstream files and any
  changes to codex memory code since `codex_ref`.

Before changing anything in the memory pipeline:

1. Find the upstream source for the file in `codex-map.yaml`.
2. Run `CODEX_REPO=/path/to/codex ./scripts/check-codex-drift.sh`.
3. If it reports drift, read the upstream diff and either port it intentionally or
   record a deliberate divergence in that mapping's `note:`.
4. Bump `codex_ref` / `codex_ref_date` once re-audited.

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
- Every agent shipped in `opencode.json` must use an allowlist: `"*": "deny"`
  first. The consolidator allows only the file tools it needs; the V1 extractor
  allows only `StructuredOutput` to return its result. Never
  allow shell, network, task delegation, IDE, or MCP tools; that is the sandbox
  (D2), and `tests/agents.test.ts` enforces it.
- opencode2 support lives in `src/v2/` and reuses the V1 pipeline via a
  V1-client shim (`src/v2/shim.ts`). User-facing controls: `docs/usage.md#memory-panel`.
  Rules: never edit V1 behavior for V2 needs (adapt
  in `src/v2/`); `opencode.json` stays the V1 `agent` bundle (same D2
  allowlist; V2 agents are provisioned at runtime; V2 action names: `edit`
  covers write/patch; `tests/v2-agents.test.ts` enforces it);
  `bun run contract:v2` must pass alongside `bun run contract`. The package
  `./tui` export is `src/tui.ts` (OpenCode 1.18.29+ requires `default.tui()` and
  must not import the V2 TUI SDK). The terminal panel is `src/v2/tui.tsx`,
  lazy-loaded from that wrapper's
  `setup()`: `setup()` must only claim slots (Solid-scoped APIs like
  `keymap.layer` belong in slot components), the TUI bundle may import only
  `@opencode/plugin/tui` + `solid-js` + `@opentui/solid`, and `bun run build`
  compiles the JSX via `scripts/build-tui.ts`. Desktop uses `src/v2/gui.tsx`
  and the `./gui-experimental` export. The clients share `status-rpc.ts`,
  `library-rpc.ts`, and `panel-library.ts` under `src/v2/`.

## Packaging & releases

- Runtime assets must ship inside `dist/`: `bun run build` compiles and copies
  `src/templates/` and `opencode.json` there. Anything the plugin reads via
  `import.meta.dirname` at runtime has to exist under `dist/` in the published
  package — `bun run smoke` loads the built entry the way opencode does and
  runs automatically at prepack, gating `npm pack`/`npm publish`.
- npm versions are immutable: fix a broken release by bumping the patch
  version, never by re-publishing.
- Exact npm pins stay fixed. For current OpenCode 2 update behavior, see
  [Updating the plugin](docs/troubleshooting.md#updating-the-plugin).
  To test a release before publishing, run `npm pack`, install the tarball
  into a scratch directory, and point an isolated config's `plugins` (2.x)
  or `plugin` (1.x) at that installed directory. No host cache edits are needed.

## Commit hygiene

- Do not add `Co-Authored-By` trailers. Keep messages concise and factual.
- Only commit/push when explicitly asked.
