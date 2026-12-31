# CI and agentic tooling

Maintainer reference. Using the plugin needs none of this; for code changes, start with
[`CONTRIBUTING.md`](../CONTRIBUTING.md).

## Workflows

| Workflow                                                           | Purpose                                                                        |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------ |
| [CI](workflows/ci.yml)                                             | Format, typecheck, tests, build, smoke and OpenCode host contract              |
| [Codex upstream drift](workflows/codex-drift.yml)                  | Daily check of watched Codex files; opens or updates the drift PR              |
| [Branch maintenance](workflows/codex-drift-branch-maintenance.yml) | Handles rebase conflicts and outdated drift branches                           |
| [PR classification](workflows/codex-drift-classification.yml)      | Labels a drift PR as reference-only or implementation included                 |
| [Drift agent](workflows/drift-agent.yml)                           | Starts an [audit](workflows/drift-audit.md) or a [fix](workflows/drift-fix.md) |
| [Copilot result](workflows/copilot-drift-result.yml)               | Publishes Copilot cloud agent results                                          |
| [Copilot setup](workflows/copilot-setup-steps.yml)                 | Prepares the Copilot agent environment                                         |

## Agent context

- [`AGENTS.md`](../AGENTS.md): rules for coding agents, including the Codex alignment procedure.
- [`codex-map.yaml`](../codex-map.yaml): source provenance, pinned Codex reference and recorded divergences.

## Drift automation (agentic workflows)

A maintainer review is requested when a drift PR is ready to merge, or when the agents cannot resolve it. Nothing merges
by itself.

1. A drift PR is a draft until an audit passes. The [drift agent](workflows/drift-agent.yml) starts an
   [audit](workflows/drift-audit.md) for every new head, so it also covers rebases, manual pushes and
   audit runs that died.
2. The audit runs the checks itself, gives the agent the full watched upstream diff and source and no write
   access, and reports in one comment plus the `drift-audit` commit status. Findings are validated against that
   evidence before anything is published.
3. A clean audit marks the PR ready and requests a maintainer review. With blockers, a [fix agent](workflows/drift-fix.md)
   commits to the same branch, limited to `src/`, `tests/`, `docs/` and `README.md`, and the result is audited
   again. After two rounds, or when the fix agent changes nothing, the PR goes to the maintainer.

Both agents are [GitHub Agentic Workflows](https://github.github.com/gh-aw/) using the `codex` engine against the
OpenCode Go Inference API (`https://opencode.ai/inference/go/openai/v1`) with model `muse-ember-1.1` at max reasoning
effort. Recompile with `gh aw compile`. The Codex model catalogue for OpenCode Go models lives in
`.github/codex-models.json`; add an entry there before switching models. They need the `OPENCODE_API_KEY` secret: an
OpenCode Go API key created in the OpenCode Console with the **Models only** permission, in addition to the bot token
from the setup below. Running the
audit by hand with its `replay` input checks a past `<base>..<head>` range of this repository without publishing.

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

Bot commits use Conventional Commits. The fix agent's temporary checkout runs a `prepare-commit-msg` hook before
publication. It preserves subjects such as `fix(memory): keep session IDs on resume` and adds `fix(drift):` to plain
subjects. Copilot re-authoring applies the same rule, using `docs(drift):` for findings-only commits.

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
