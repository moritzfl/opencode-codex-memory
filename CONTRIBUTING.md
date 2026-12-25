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
   CODEX_REPO=/path/to/codex node --experimental-strip-types scripts/check-codex-drift.ts
   ```

   If upstream moved since `codex_ref`, port the change intentionally (or
   record a deliberate divergence), then bump `codex_ref` / `codex_ref_date`
   and replace the audit note as described in [`AGENTS.md`](AGENTS.md#staying-aligned-with-codex).

   Skip this step for pure plugin/host fixes that have no codex counterpart
   (opencode integration, packaging, host API adapters, tooling, docs-only,
   and similar). Still keep any divergence from mapped behavior deliberate
   and noted in `codex-map.yaml` if you touch those paths.

## Drift automation (agentic workflows)

You are asked for a review when a drift PR is ready to merge, or when the agents cannot resolve it. Nothing merges
by itself.

1. A drift PR is a draft until an audit passes. The [drift agent](.github/workflows/drift-agent.yml) starts an
   [audit](.github/workflows/drift-audit.md) for every new head, so it also covers rebases, manual pushes and
   audit runs that died.
2. The audit runs the checks itself, gives the agent the full watched upstream diff and source and no write
   access, and reports in one comment plus the `drift-audit` commit status. Findings are validated against that
   evidence before anything is published.
3. A clean audit marks the PR ready and requests your review. With blockers, a [fix agent](.github/workflows/drift-fix.md)
   commits to the same branch, limited to `src/`, `tests/`, `docs/` and `README.md`, and the result is audited
   again. After two rounds, or when the fix agent changes nothing, you are asked.

Both agents are [GitHub Agentic Workflows](https://github.github.com/gh-aw/); recompile with `gh aw compile`. They
need the `COPILOT_GITHUB_TOKEN` secret (a fine-grained token with only the **Copilot Requests** permission) in
addition to the bot token from the setup below. Running the audit by hand with its `replay` input checks a past
`<base>..<head>` range of this repository without publishing.

Set the repository variable `DRIFT_AGENT` to `copilot` to go back to Copilot cloud agent audits, described below.
Copilot resolves rebase conflicts in both modes.

## One-time Copilot drift automation setup

Deterministic drift detection and classification work without Copilot. Publication,
PR-body maintenance, pushes, and CI dispatch use `COPILOT_BOT_TOKEN` when configured,
otherwise `GITHUB_TOKEN`; the human main PAT is never a publication fallback.
`github-actions`-authored PRs can require approval. The Copilot Agent Task uses the
main PAT exclusively and is skipped without it. Aligned reruns never
create reference commits; they can publish an existing branch diff when its PR is missing.
The PR description answers why Copilot does or does not recommend merging, one reason per upstream change. Copilot
checks its note with `check-findings` before committing.

While Copilot is working on a drift branch, publication and maintenance leave it alone until their next run.

An audit that finishes without committing findings is requested again by the next drift or maintenance run.

Like Renovate, automation rebuilds an outdated branch instead of rebasing it: if the branch changes only the
reference, date and audit note in `codex-map.yaml` and `main`'s reference has moved since, it becomes `main` plus the
current reference, in the same PR, followed by a new audit. Anything else, including mapping notes, is kept and rebased.

A Copilot session commits in the name of the account that started it. Once the session has finished, the result
workflow re-authors those commits as the bot account and keeps Copilot as co-author. The automation's own commits use
the bot account too. Re-authored commits lose GitHub's Verified badge.

GitHub holds workflows for approval after Copilot pushes. The result workflow then starts CI itself and rebuilds
"What this PR changes", but only when the branch itself changed nothing in `.github/`; otherwise it asks for approval.
Bot pushes run workflows without approval, so publication and maintenance never push a branch that changes `.github/`.

A dedicated maintenance workflow runs on pushes to `main`, on schedule, and on manual dispatch. Like Renovate, it leaves a
branch behind `main` alone unless it no longer rebases cleanly. It only tries the rebase and never pushes it; a conflict
requests a separate same-branch coding task limited to conflict resolution, format/typecheck/tests, and pushing without
merge. A push to `main` never requests an audit; it only asks Copilot to resolve such a conflict, for example after a new
drift baseline lands on `main`. The daily publisher run fast-forwards or rebases the branch onto `origin/main`, preserving
all branch commits; only that rebase uses `--force-with-lease` with the captured old remote SHA, and all other pushes are
regular fast-forwards. A reference-only PR is automatically closed and its branch deleted only when main is already
aligned; implementation, test, tooling, and other changes remain open.

Each PR description reads top-down for a reviewer: a one-line status, Copilot's findings, what
changed upstream, what the PR changes, then collapsed evidence. Copilot's run log does not
contain its conclusions, so the task asks it to commit them to the short
`# Latest audit:` note in `codex-map.yaml`, starting with `Recommendation: merge.` or
`Recommendation: do not merge yet.` While a note exists for the pinned Codex version, no
repeat audit is requested; restore the placeholder note to ask for one. The status
recommends merging only when Copilot recorded that advice and the checks passed.

For machine-user publication plus actual same-branch coding execution:

1. Add the dedicated `moritzfl-bot` machine user as a repository collaborator with
   **Write** access. Create a classic PAT owned by that account because fine-grained
   PATs cannot currently access a personal-user repository merely as an outside
   collaborator. Grant only `repo` and `workflow`, set a short expiration, and use it
   only for this repository. It does not need **Agent Tasks** permission. Store it as
   the repository Actions secret `COPILOT_BOT_TOKEN`; the collaborator role and short
   lifetime limit the broad classic-token scope.
2. Keep the user-to-server PAT owned by `moritzfl` as `COPILOT_AGENT_TOKEN`. Grant **Agent
   tasks: read/write**, plus **metadata: read** and the same publication permissions.
   The owner must have Copilot coding-agent access. Never commit or print either token.

Configured PATs are preflighted with `/rate_limit` before drift processing; invalid
credentials fail clearly. Task requests use `POST /agents/repos/{owner}/{repo}/tasks`
with GitHub Auto model selection, the exact drift head ref, `base_ref: main`, and
`create_pull_request: false`. The full-head-SHA `copilot-task-requested:` marker
deduplicates successful requests; an old assignment marker does not suppress a task.
The Agent Tasks POST uses `COPILOT_AGENT_TOKEN` exclusively and never falls back to `GITHUB_TOKEN` or an
assignee/reviewer API. When it succeeds, Copilot work appears as the Copilot agent rather than as a human-authored
`@copilot` request. Manual CI dispatch is limited to newly created PRs and pushed reference updates made with
`GITHUB_TOKEN`; bot-authored branch activity relies on normal CI events to avoid duplicates.

GitHub Agent Tasks is a public preview available to Copilot Pro, Pro+, and Max, subject
to repository policy and model availability. `head_ref` plus `base_ref` targets coding
execution on the existing PR branch; this is distinct from the Issues assignee API, which
can request review/assignment without guaranteeing a coding-agent session or edit. A live
run is still required to verify account, repository-policy, and endpoint availability. If the endpoint
returns 403 or 422, automation posts an `@copilot` comment prefixed
`[Automated drift CI fallback — GitHub Agent Tasks API unavailable]`. Fallback comments use the bot token when configured, otherwise `GITHUB_TOKEN`, so they do not
require human main-token authorship; server-to-server `GITHUB_TOKEN` cannot start Agent Tasks.
Therefore, prefer a main PAT with **Agent tasks: write** so direct API creation succeeds. GitHub Auto selects the model, and other API failures fail visibly.

## Development

Use the Bun version in [`package.json`](package.json) (`packageManager`)
locally. CI pins the minimum `engines.bun` floor through `BUN_VERSION`; keep
those values in sync. The Node.js version is `NODE_VERSION` in the
[CI workflow](.github/workflows/ci.yml). The smoke
test packs the plugin with npm and installs it into a clean consumer.

```bash
bun install --frozen-lockfile
bun test
bun run typecheck
bun run format:check
bun run build && bun run smoke
bun run contract # requires opencode2 on PATH
bun run e2e:reload # isolated real-host reload/multi-location e2e; no LLM required
```

GitHub Actions runs formatting, typecheck, tests, build, smoke and the isolated
OpenCode 2 contract on every PR to `main`. Windows CI also runs
`npm pack --dry-run` to exercise the build and smoke test under native Windows.
The host contract boots the installed tarball and checks server/TUI discovery,
permissions, and routing through a fork. It also requires Desktop GUI discovery
on OpenCode 2.6+. CI tests the minimum server/TUI host (2.4.4), GUI floor
(2.6.0), and SDK-matched release, or the latest OpenCode 2 release in place of
the SDK match in the weekly run. CI repeats two real reloads per host against
the packed install and checks owner continuity, note visibility, conflict
rejection, eviction, and DB handles. For a local run, `bun run e2e:reload`
defaults to five reloads against the source build. Set `OPENCODE_BIN` to select
a host, `OCM_E2E_PLUGIN_ROOT` to test a packed install, `OCM_E2E_RELOADS` to
change the count, and `OPENCODE_LIVE_KEEP=1` to preserve sandbox evidence.
Credentialed `live:*` checks stay manual.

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
bun run live:e2e --dual-write # both memory stores, including a V1-to-V2 cutover
bun run live:e2e --version v2 # Memory V2 only
```

- Store/DB tests use a temp root via `OPENCODE_CODEX_MEMORY_TEST_ROOT`.
  Production relocation of just memory files is `home` /
  `OPENCODE_CODEX_MEMORY_HOME` (TEST_ROOT still wins in tests).
- Templates in `src/templates/*.md` are ported from codex with deliberate
  platform adaptations — never byte-copy them from upstream. Read the mapping
  `note:` in `codex-map.yaml` first; `tests/prompts.test.ts` guards the
  citation/tool/placeholder contracts.
- Every memory agent must start its permissions with `"*": "deny"`. The
  consolidator may use only the file tools it needs; extraction is a tool-less
  generation call. Shell, network, delegation, IDE, and MCP tools remain
  denied. See `tests/v2-agents.test.ts`.
- For host SDK updates, run the OpenCode 2 contract. For panel changes, check
  Desktop and terminal with both memory versions. Include a V1 conversation
  under a V2 default and a normal V2 workspace with no handbook or skills.

## Documentation

- Keep the README focused on installation, first use, and choosing memory
  behavior. Task guides in `docs/` hold configuration, storage, integrations,
  and troubleshooting; `ARCHITECTURE.md` holds implementation details.
- Use **Memory V1/V2** for the learning implementations. Explain their
  trade-offs where users choose between them. Server/TUI supports
  **OpenCode 2.4.4+**; the Desktop Psychoscript panel requires **2.6.0+**.
  Do not add host-generation branches.
- Keep full setup examples copyable for the labeled OpenCode version. Label
  options-only snippets and link to where they belong in the config.
- Keep operational instructions in one guide and link to them from the
  conceptual tour. Check relative links and anchors when moving sections.

## Commits

- Concise, factual messages (`type: summary`, matching the existing history).
- No `Co-Authored-By` trailers.
