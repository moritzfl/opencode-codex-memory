# Contributing

Thanks for your interest in improving `opencode-codex-memory`.

Looking for installation or configuration? Start with the
[user documentation](README.md#start-here).

## What this project is (and isn't)

This repo has one goal: **a faithful port of codex's memory system to
opencode**. It is not a general-purpose memory plugin, and it does not aim to
grow its own feature set.

**Any PR that breaks parity with the codex memory implementation will be
rejected.** That includes, concretely:

- Adding memory features codex doesn't have (e.g. schema-level or job-level
  project partitioning — memory is global, see the design invariant in
  `AGENTS.md`).
- Changing pipeline behavior (extraction, consolidation, retention, redaction,
  citations, rate gating) in ways that diverge from codex without a documented
  reason.
- Renaming options or defaults away from their codex counterparts
  (`MemoriesToml` / `MemoriesConfig`).

Divergences are sometimes necessary — opencode's plugin API is not codex's
runtime. Those are fine **only** when they are deliberate and recorded as a
`note:` on the relevant mapping in `codex-map.yaml`. See `ARCHITECTURE.md`
(D1–D6) for the existing load-bearing workarounds.

## Before you open a PR

1. Read `ARCHITECTURE.md` and `AGENTS.md`.
2. If the change touches memory pipeline behavior or a file listed in
   `codex-map.yaml`, find its upstream source there and run the drift check
   against a local codex checkout:

   ```bash
   CODEX_REPO=/path/to/codex ./scripts/check-codex-drift.sh
   ```

   If upstream moved since `codex_ref`, port the change intentionally (or
   record a deliberate divergence), then bump `codex_ref` / `codex_ref_date`.

   Skip this step for pure plugin/host fixes that have no codex counterpart
   (opencode integration, packaging, host API adapters, tooling, docs-only,
   and similar). Still keep any divergence from mapped behavior deliberate
   and noted in `codex-map.yaml` if you touch those paths.

## Development

Use the Bun version in [`package.json`](package.json) (`packageManager`) and
the Node.js version in the [CI workflow](.github/workflows/ci.yml)
(`NODE_VERSION`). The minimum supported Bun is in `engines.bun`. The smoke
test packs the plugin with npm and installs it into a clean consumer.

```bash
bun install --frozen-lockfile
bun test
bun run typecheck
bun run format:check
bun run build && bun run smoke
OPENCODE_BIN=/path/to/opencode-1.x bun run contract
bun run contract:v2 # requires opencode2 on PATH
```

GitHub Actions runs formatting, typecheck, tests, build, smoke and isolated
host contracts on every PR to `main`. Windows CI also runs `npm pack --dry-run`
to exercise the build and smoke test under native Windows. Both host generations
run at their floor and against the version pinned by their SDK dependency.
The OpenCode 2 contract boots the installed tarball and checks Desktop entry
discovery on hosts that support it. The weekly job checks the latest release
within each major in place of the SDK-matched version. Credentialed `live:*`
checks stay manual.

Apply formatting with `bun run format` (Prettier). Prompt templates under
`src/templates/` are intentionally excluded; see `.prettierignore`.

Live checks against the **official** opencode binary (XDG-sandboxed; never
touches your real memory home or host OpenCode credentials). Copy
`.env.example` to `.env` and set:

- `OPENCODE_LIVE_API_KEY`
- `OPENCODE_LIVE_BASE_URL` (OpenAI-compatible `/v1` endpoint)
- `OPENCODE_LIVE_MODEL` (model id, or `provider/id` — prefix is stripped)

No API key? Use the local OpenAI-compatible proxy in
[LLM Subscription Usage](https://github.com/moritzfl/openai-usage-quota-intellij)
(IntelliJ plugin): enable it, then paste **Copy Base URL** into
`OPENCODE_LIVE_BASE_URL` and **Copy API Key** into `OPENCODE_LIVE_API_KEY`.

```bash
cp .env.example .env   # then fill in key + endpoint + model
bun run live:read      # system-prompt injection only
bun run live:e2e       # full write pipeline (Phase 1 + 2 + closed loop)
```

- Store/DB tests use a temp root via `OPENCODE_CODEX_MEMORY_TEST_ROOT`.
  Production relocation of just memory files is `home` /
  `OPENCODE_CODEX_MEMORY_HOME` (TEST_ROOT still wins in tests).
- Templates in `src/templates/*.md` are ported from codex with deliberate
  platform adaptations — never byte-copy them from upstream. Read the mapping
  `note:` in `codex-map.yaml` first; `tests/prompts.test.ts` guards the
  citation/tool/placeholder contracts.
- Every agent shipped in `opencode.json` must start its permissions with
  `"*": "deny"`. The consolidator may use only the file tools it needs; the
  OpenCode 1.x extractor may use only `StructuredOutput`. OpenCode 2
  extraction is a tool-less generation call. Shell, network, delegation, IDE,
  and MCP tools remain denied. See `tests/agents.test.ts` and `tests/v2-agents.test.ts`.
- For host SDK updates, run both contract checks. For panel changes, check
  Desktop and terminal with both memory versions. Include a V1 conversation
  under a V2 default and a normal V2 workspace with no handbook or skills.

## Documentation

- Keep the README focused on installation, first use, and choosing memory
  behavior. Task guides in `docs/` hold configuration, storage, integrations,
  and troubleshooting; `ARCHITECTURE.md` holds implementation details.
- Use **Memory V1/V2** for the learning implementations. Explain their
  trade-offs where users choose between them. Mention **OpenCode 1.x/2.x**
  where setup or an available control differs, without requiring users to
  understand the host APIs.
- Keep full setup examples copyable for the labeled OpenCode version. Label
  options-only snippets and link to where they belong in the config.
- Keep operational instructions in one guide and link to them from the
  conceptual tour. Check relative links and anchors when moving sections.

## Commits

- Concise, factual messages (`type: summary`, matching the existing history).
- No `Co-Authored-By` trailers.
