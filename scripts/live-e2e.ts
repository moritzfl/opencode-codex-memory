/**
 * Full write-pipeline live E2E against the official opencode release.
 *
 * XDG sandbox:
 *   read-path → work sessions → real idle → Phase 1 → Phase 2 →
 *   closed-loop injection → citation (soft) → memory_reset
 *
 * Needs: opencode in PATH, `.env` live credentials (API key + OpenAI-compatible
 * base URL + model). Never reads the host OpenCode DB / auth.json.
 * `opencode run` alone is NOT enough for the write path — extraction needs a
 * process that outlives the idle event, so this driver uses `opencode serve`.
 *
 * Flaky points (handled here):
 *   - serve must outlive the extraction pass (not `opencode run`)
 *   - min_rollout_idle_hours 0.01 so work sessions age out on the real clock
 *   - max_rollouts_per_startup raised to 8; 30s in-process rate gate
 *   - Phase 2 6h cooldown cleared via job-row delete on fresh DB
 *
 *   bun run live:e2e
 *   OPENCODE_LIVE_KEEP=1 bun run live:e2e
 *   bun run live:e2e -- --skip-reset --skip-citation
 *
 * On OpenCode 2 hosts, a quota-exhausted stub model leads both model chains,
 * so every run also proves backup-model fallback.
 */
import fs from "fs"
import path from "path"
import {
  MARKER,
  MARKER_LINE,
  api,
  clearPhase2Job,
  captureLiveEvidence,
  createSandbox,
  createSession,
  log,
  memoryDbPath,
  promptSession,
  opencodeVersion,
  requireAuth,
  requireModels,
  semverGte,
  whichOpencode,
  sleep,
  sqlAll,
  startServe,
  tail,
  waitFor,
  writeSummary,
  type Sandbox,
  type ServeHandle,
} from "./lib/harness.js"
import { extractCitedSessionIds } from "../src/citation.js"
import { MEMORY_V2_SUMMARY_MAX_BYTES } from "../src/token.js"

// Real artifacts + repeated user constraints meet Codex's minimum-signal gate.
// Sketch-only Q&A may correctly produce all-empty extraction output.
const FACTS = [
  {
    title: "e2e-csv-util",
    fact: "E2E_FACT_CSV: built a TypeScript CSV parser returning typed rows under strict mode",
    recalled: /\b000742\b|\bCSV\b[\s\S]*\bleading zero(?:e?s)?\b|\bleading zero(?:e?s)?\b[\s\S]*\bCSV\b/i,
    prompt:
      "Implement src/csv.ts and tests/csv.test.ts using TypeScript and bun:test. Export parseCsv(text: string): string[][], supporting commas, newlines, quoted fields, doubled quotes, and CRLF. Project decision E2E_FACT_CSV: warehouse identifiers such as 000742 must always remain strings with leading zeroes; never infer numbers, trim fields, or silently repair malformed quotes. Throw on unterminated quotes. Add regression tests and run them. Use file/shell tools for this implementation, but do not call memory tools; background learning handles this conversation.",
    followup:
      "For all future CSV changes in this repo, preserving identifier 000742 exactly is mandatory because our warehouse joins use string keys. Confirm the regression passes with bun test tests/csv.test.ts and report the result. No memory tool calls.",
    artifact: "src/csv.ts",
  },
  {
    title: "e2e-result-type",
    fact: "E2E_FACT_RESULT: refactored error handling to a Result type instead of throwing",
    recalled: /\bLEDGER_(?:NEGATIVE_AMOUNT|INVALID_AMOUNT)\b/i,
    prompt:
      "Implement src/result.ts and tests/result.test.ts using TypeScript and bun:test. Export Result<T,E> = {ok:true,value:T}|{ok:false,error:E} and parseAmount(text:string): Result<number,string>. Project decision E2E_FACT_RESULT: negative amounts return error code LEDGER_NEGATIVE_AMOUNT, malformed amounts return LEDGER_INVALID_AMOUNT, and callers must never catch exceptions. This is our ledger UI's permanent error contract. Add tests for -1, nonsense, and 42; run them. Use file/shell tools, but no memory tool calls.",
    followup:
      "Keep LEDGER_NEGATIVE_AMOUNT stable in all future ledger work: our UI translations key off it. Verify parseAmount('-1') returns that error without throwing and run bun test tests/result.test.ts. No memory tool calls.",
    artifact: "src/result.ts",
  },
  {
    title: "e2e-readme",
    fact: "E2E_FACT_README: wrote a README section explaining the two-phase memory plugin",
    recalled: /\bbun test tests\/csv\.test\.ts tests\/result\.test\.ts\b/i,
    prompt:
      "Update README.md with our permanent contribution workflow. Project decision E2E_FACT_README: this repo uses Bun only; run bun test tests/csv.test.ts tests/result.test.ts before every change, preserve CSV string identifiers, and keep ledger error codes stable. Document that the memory plugin uses Phase 1 extraction then Phase 2 consolidation. Read the implementation and run that exact verification command before documenting success. No memory tool calls.",
    followup:
      "For future work always use the exact targeted Bun test command from README, never substitute npm test. Confirm both CSV and Result tests passed and that README records the command. No memory tool calls.",
    artifact: "README.md",
  },
] as const

type Args = {
  keep: boolean
  skipReset: boolean
  skipCitation: boolean
  memoryVersion: "v1" | "v2"
  dualWrite: boolean
  phase1TimeoutMs: number
  phase2TimeoutMs: number
}

function parseArgs(argv: string[]): Args {
  return {
    keep: argv.includes("--keep") || process.env.OPENCODE_LIVE_KEEP === "1",
    skipReset: argv.includes("--skip-reset"),
    skipCitation: argv.includes("--skip-citation"),
    dualWrite: argv.includes("--dual-write"),
    memoryVersion:
      argv.includes("--version") && argv[argv.indexOf("--version") + 1] === "v2"
        ? "v2"
        : process.env.OPENCODE_LIVE_MEMORY_VERSION === "v2"
          ? "v2"
          : "v1",
    phase1TimeoutMs: numEnv("OPENCODE_LIVE_PHASE1_TIMEOUT_MS", 12 * 60_000),
    phase2TimeoutMs: numEnv("OPENCODE_LIVE_PHASE2_TIMEOUT_MS", 20 * 60_000),
  }
}

const EXHAUSTED_MODELS = ["extract-quota", "consolidate-quota"] as const

/**
 * OpenAI-compatible upstream whose account is out of quota (canonical 429
 * insufficient_quota body). Placed first in both model chains so the real
 * host must surface the failure and the plugin must fall back.
 */
function startQuotaExhaustedUpstream() {
  const hits = new Map<string, number>()
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body = (await request.json().catch(() => ({}))) as { model?: unknown }
      const model = String(body.model)
      hits.set(model, (hits.get(model) ?? 0) + 1)
      return Response.json(
        {
          error: {
            message: "You exceeded your current quota, please check your plan and billing details.",
            type: "insufficient_quota",
            code: "insufficient_quota",
          },
        },
        { status: 429 },
      )
    },
  })
  return { hits, url: `${server.url.href}v1`, stop: () => server.stop(true) }
}

/** Adds the exhausted provider to the sandbox config for both host generations. */
function addExhaustedProvider(sandbox: Sandbox, baseURL: string): void {
  const file = path.join(sandbox.configHome, "opencode", "opencode.json")
  const config = JSON.parse(fs.readFileSync(file, "utf8"))
  const models = (v2: boolean) =>
    Object.fromEntries(EXHAUSTED_MODELS.map((id) => [id, v2 ? { name: id, modelID: id } : { name: id }]))
  config.provider = {
    ...config.provider,
    exhausted: {
      npm: "@ai-sdk/openai-compatible",
      name: "Exhausted",
      options: { baseURL, apiKey: "test-only" },
      models: models(false),
    },
  }
  config.providers = {
    ...config.providers,
    exhausted: {
      name: "Exhausted",
      package: "@opencode/ai/providers/openai-compatible",
      settings: { baseURL, apiKey: "test-only" },
      models: models(true),
    },
  }
  fs.writeFileSync(file, JSON.stringify(config, null, 2) + "\n")
}

function numEnv(name: string, fallback: number): number {
  const v = process.env[name]?.trim()
  if (!v) return fallback
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

async function triggerIdle(serve: ServeHandle, sandbox: Sandbox): Promise<void> {
  const sid = await createSession(serve, sandbox, "e2e-trigger")
  await promptSession(serve, sandbox, sid, "Reply with exactly: ok", { timeoutMs: 120_000 })
}

function stage1Rows(sandbox: Sandbox) {
  return sqlAll<{
    session_id: string
    raw_memory: string
    rollout_summary: string
    usage_count: number
  }>(
    memoryDbPath(sandbox),
    `SELECT session_id, raw_memory, rollout_summary, usage_count FROM memory_stage1_outputs ORDER BY source_updated_at DESC`,
  )
}

function stage1Jobs(sandbox: Sandbox) {
  return sqlAll<{ job_key: string; status: string; last_error: string | null }>(
    memoryDbPath(sandbox),
    `SELECT job_key, status, last_error FROM memory_jobs WHERE kind='memory_stage1'`,
  )
}

function phase2Job(sandbox: Sandbox) {
  return sqlAll<{ status: string; last_error: string | null; finished_at: number | null }>(
    memoryDbPath(sandbox),
    `SELECT status, last_error, finished_at FROM memory_jobs
     WHERE kind='memory_consolidate_global' AND job_key='global'`,
  )[0]
}

/**
 * A clean phase-2 success. The row may read `pending` again when a late
 * extraction enqueued consolidation after the successful run: Codex keeps
 * `finished_at`/`last_error` NULL then the claim is cooldown-skipped, and it
 * documents that the watermark is not a dirty check — the workspace diff is.
 * Requiring literal `done` flakes whenever that enqueue lands after success.
 */
function phase2Consolidated(sandbox: Sandbox): boolean {
  const job = phase2Job(sandbox)
  if (!job || job.last_error !== null || job.finished_at === null) return false
  if (job.status !== "done" && job.status !== "pending") return false
  return (
    (sqlAll<{ max_thread_count: number }>(
      memoryDbPath(sandbox),
      "SELECT max_thread_count FROM consolidation_progress WHERE singleton=1",
    )[0]?.max_thread_count ?? 0) > 0
  )
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const models = requireModels()
  const bin = whichOpencode()
  log("e2e", `bin ${bin} @ ${opencodeVersion(bin)}`)
  log("e2e", `models model=${models.model} small=${models.smallModel}`)

  // Backup models are OpenCode 2 only (1.x keeps the first model of a chain),
  // and cost V2 one instant request per exhausted model, so always test them.
  const quota = semverGte(opencodeVersion(bin), "2.0.0") ? startQuotaExhaustedUpstream() : null
  // Separate exhausted models per phase: quota backoff is per model, so a
  // shared one would make consolidation skip it instead of failing over.
  const extractModel = quota ? `exhausted/${EXHAUSTED_MODELS[0]}, ${models.model}` : models.model!
  const consolidationModel = quota ? `exhausted/${EXHAUSTED_MODELS[1]}, ${models.model}` : models.model!
  if (quota) log("e2e", `model fallback: extract=${extractModel} consolidate=${consolidationModel}`)

  const sandbox = createSandbox({
    keep: args.keep,
    model: models.model,
    smallModel: models.smallModel,
    memoryVersion: args.memoryVersion,
    // Extraction/consolidation quality is the point of this suite — pin both
    // to the main model so a tiny small_model cannot no-op every stage1 job.
    pluginOptions: {
      extract_model: extractModel,
      consolidation_model: consolidationModel,
      dual_write: args.dualWrite,
    },
  })
  if (quota) addExhaustedProvider(sandbox, quota.url)
  let serve: ServeHandle | null = null
  const shadow: Sandbox = {
    ...sandbox,
    memoryVersion: sandbox.memoryVersion === "v1" ? "v2" : "v1",
    memories: path.join(sandbox.opencodeData, sandbox.memoryVersion === "v1" ? "memories_v2" : "memories"),
  }
  const targets = args.dualWrite ? [sandbox, shadow] : [sandbox]
  const evidence = captureLiveEvidence(sandbox)
  let failures = 0
  const check = (ok: boolean, step: string, msg: string) => {
    if (ok) log(step, `OK — ${msg}`)
    else {
      console.error(`[${step}] FAIL — ${msg}`)
      failures++
    }
  }
  const checkV2Injection = (sessionID: string, step: string) => {
    const summaries = evidence
      .injections()
      .filter((row) => row.sessionID === sessionID)
      .map((row) => row.summary)
    check(summaries.length > 0, step, "native hook captured V2 summary injection")
    check(
      summaries.length > 0 && summaries.every((summary) => Buffer.byteLength(summary) <= MEMORY_V2_SUMMARY_MAX_BYTES),
      step,
      "V2 injection stays under 10k UTF-8 bytes, including the truncation marker",
    )
    return summaries
  }

  try {
    requireAuth()
    writeSummary(sandbox, `${MARKER_LINE}\n`)
    log("e2e", `sandbox ${sandbox.root}`)
    log("e2e", `plugin ${sandbox.pluginFileUrl}`)
    log("e2e", `memory version ${sandbox.memoryVersion} root ${sandbox.memories}`)

    // ----- Step 1: read path -----
    serve = await startServe(sandbox)
    log("read", `serve ${serve.baseUrl}`)
    {
      const sid = await createSession(serve, sandbox, "e2e-read")
      if (serve.v2) {
        // Creating a session starts location activation but does not wait for its RPC.
        await waitFor(
          "V2 memory status RPC",
          async () => {
            const status = await api(
              serve!,
              sandbox,
              "POST",
              "/api/rpc/opencode-codex-memory/status",
              { input: {} },
              { "location[directory]": sandbox.project },
              AbortSignal.timeout(5_000),
            )
            const response = status.json as {
              type?: string
              output?: { extractModel?: string; consolidationModel?: string }
            } | null
            if (response?.type === "rpc.unavailable") return false
            if (
              status.status !== 200 ||
              response?.output?.extractModel !== extractModel ||
              response.output.consolidationModel !== consolidationModel
            ) {
              throw new Error(`plugin options not applied: ${status.text}`)
            }
            return true
          },
          { timeoutMs: 30_000, intervalMs: 200 },
        )
        log("config", "OK — V2 plugin received configured model options")
      }
      const text = await promptSession(
        serve,
        sandbox,
        sid,
        `What do you remember from memory? If you see ${MARKER}, repeat that whole marker line exactly.`,
        { timeoutMs: 300_000 },
      )
      check(text.includes(MARKER), "read", "memory_summary visible to model")
      if (!text.includes(MARKER)) {
        console.error("model reply:", text.slice(0, 1000))
      }
    }

    // ----- Step 2: work sessions -----
    log("work", `creating ${FACTS.length} substantive sessions`)
    const workIds: string[] = []
    for (const f of FACTS) {
      const sid = await createSession(serve, sandbox, f.title)
      const reply = await promptSession(serve, sandbox, sid, f.prompt, { timeoutMs: 300_000 })
      // Second turn so the transcript is more than a single Q&A.
      await promptSession(serve, sandbox, sid, f.followup, { timeoutMs: 180_000 })
      workIds.push(sid)
      check(fs.existsSync(path.join(sandbox.project, f.artifact)), "work", `${f.artifact} implemented`)
      log("work", `${sid} (${f.title}) reply_len=${reply.length}`)
      await sleep(1500)
    }
    const noteDir = path.join(sandbox.memories, "extensions", "ad_hoc", "notes")
    check(
      !fs.existsSync(noteDir) || fs.readdirSync(noteDir).length === 0,
      "work",
      "ordinary work completed without direct memory notes",
    )

    // ----- Step 3: wait real idle, then trigger -----
    // 0.01h = 36s. Do not forge sqlite timestamps — that would not test
    // OpenCode 2's own session clock.
    const idleMs = 45_000
    log("idle", `waiting ${idleMs}ms for min_rollout_idle_hours=0.01`)
    await sleep(idleMs)
    for (const target of targets) clearPhase2Job(target)
    log("idle", "triggering idle via short session")
    await triggerIdle(serve, sandbox)
    log("idle", `memory.db ${fs.existsSync(memoryDbPath(sandbox)) ? "present" : "missing"}`)

    // ----- Step 4: Phase 1 -----
    log("phase1", `waiting up to ${args.phase1TimeoutMs}ms for stage1 outputs`)
    const phase1Started = Date.now()
    let lastTrigger = phase1Started
    try {
      await waitFor(
        "phase1 outputs",
        () => {
          const rows = stage1Rows(sandbox).filter((r) => workIds.includes(r.session_id))
          if (rows.length > 0) return true
          const jobs = stage1Jobs(sandbox)
          if (!jobs.length && Date.now() - phase1Started > 60_000)
            throw new Error("no stage1 claims after real idle + trigger")
          // A trigger that lands while an earlier pass still runs is a no-op
          // (already_running).
          if (Date.now() - lastTrigger > 60_000 && !workIds.some((id) => jobs.some((j) => j.job_key === id))) {
            lastTrigger = Date.now()
            log("phase1", "work sessions still unclaimed — triggering idle again")
            void triggerIdle(serve!, sandbox).catch(() => {})
          }
          const failed = jobs.filter((j) => j.status === "failed" || (j.last_error && j.status !== "done"))
          if (failed.length >= FACTS.length) {
            throw new Error(`all stage1 jobs failed: ${failed.map((j) => `${j.job_key}:${j.last_error}`).join("; ")}`)
          }
          // Work sessions finished as selective no-output — fail fast (do not
          // burn the full phase1 timeout waiting for rows that will never come).
          const workDone = workIds.filter((id) => jobs.some((j) => j.job_key === id && j.status === "done"))
          if (workDone.length >= workIds.length && rows.length === 0) {
            throw new Error(
              `all ${workIds.length} work sessions extracted as no-output (model too selective or transcripts empty)`,
            )
          }
          return false
        },
        { timeoutMs: args.phase1TimeoutMs, intervalMs: 3000 },
      )
    } catch (e) {
      const jobs = stage1Jobs(sandbox)
      console.error("stage1 jobs:", JSON.stringify(jobs, null, 2))
      console.error("serve log tail:\n", tail(serve.logPath, 50))
      throw new Error(`phase1: ${e instanceof Error ? e.message : String(e)}`)
    }

    let rows = stage1Rows(sandbox)
    log("phase1", `${rows.length} stage1 row(s)`)
    check(rows.length >= 1, "phase1", `at least one stage1 row (got ${rows.length})`)

    // Extra triggers if still under-filled (max_rollouts already 8, but rate gate is 30s).
    if (rows.length < 2) {
      log("phase1", "few rows — spacing another trigger pass")
      await sleep(35_000)
      await triggerIdle(serve, sandbox)
      await sleep(15_000)
      rows = stage1Rows(sandbox)
      log("phase1", `${rows.length} stage1 row(s) after extra trigger`)
    }

    const workRows = rows.filter((row) => workIds.includes(row.session_id))
    // Extraction can paraphrase the transcript. Require a fixture-specific
    // detail from a work session, not the test prompt's arbitrary marker.
    const learned = FACTS.filter((fact) =>
      workRows.some((row) => fact.recalled.test(`${row.raw_memory}\n${row.rollout_summary}`)),
    )
    check(learned.length > 0, "phase1", `stage1 output retains concrete work facts (${learned.length}/${FACTS.length})`)
    if (sandbox.memoryVersion === "v2") {
      check(
        workRows.some((r) => (r.rollout_summary ?? "").trim().length > 0),
        "phase1",
        "v2 rows have non-empty rollout_summary",
      )
    }

    // ----- Step 5: Phase 2 -----
    // Phase 1 already schedules phase 2 after successful extractions. Do NOT
    // clear the job row first — that races a running consolidator.
    // Completion = job status done (not merely artifacts on disk): the
    // consolidator writes MEMORY.md before markPhase2Succeeded, and
    // memory_reset refuses while isPhase2InFlight() is true.
    log("phase2", `waiting up to ${args.phase2TimeoutMs}ms for consolidate`)
    const phase2Started = Date.now()
    let nudged = false
    let loggedArtifacts = false
    try {
      await waitFor(
        "phase2 done",
        () => {
          const job = phase2Job(sandbox)
          if (job?.status === "failed") {
            throw new Error(`phase2 failed: ${job.last_error ?? "unknown"}`)
          }
          // A late enqueue after a clean success flips the row back to
          // `pending`; the claim is then cooldown-skipped. See phase2Consolidated.
          if (phase2Consolidated(sandbox)) return true

          const mem = path.join(sandbox.memories, "MEMORY.md")
          const sum = path.join(sandbox.memories, "memory_summary.md")
          const rollouts = path.join(sandbox.memories, "rollout_summaries")
          const hasRollouts = fs.existsSync(rollouts) && fs.readdirSync(rollouts).some((f) => f.endsWith(".md"))
          // Progress only — keep waiting for job done so reset is not refused.
          if (!loggedArtifacts && sandbox.memoryVersion === "v1" && fs.existsSync(mem) && hasRollouts) {
            loggedArtifacts = true
            log("phase2", "artifacts present; waiting for job status=done")
          } else if (!loggedArtifacts && fs.existsSync(sum)) {
            const summary = fs.readFileSync(sum, "utf8")
            if (!summary.includes(MARKER) && summary.trim().length > 40 && hasRollouts) {
              loggedArtifacts = true
              log("phase2", "summary rewritten; waiting for job status=done")
            }
          }

          // Nudge once after 90s if no job row appeared (phase1→phase2 chain missed).
          if (!nudged && !job && Date.now() - phase2Started > 90_000) {
            nudged = true
            log("phase2", "no job yet — clearing row + idle nudge")
            clearPhase2Job(sandbox)
            void triggerIdle(serve!, sandbox).catch(() => {})
          }
          return false
        },
        { timeoutMs: args.phase2TimeoutMs, intervalMs: 4000 },
      )
    } catch (e) {
      console.error("phase2 job:", phase2Job(sandbox))
      console.error("memories dir:", fs.existsSync(sandbox.memories) ? fs.readdirSync(sandbox.memories) : [])
      console.error("serve log tail:\n", tail(serve.logPath, 60))
      throw new Error(`phase2: ${e instanceof Error ? e.message : String(e)}`)
    }

    const memoryMd = path.join(sandbox.memories, "MEMORY.md")
    const summaryMd = path.join(sandbox.memories, "memory_summary.md")
    const rollouts = path.join(sandbox.memories, "rollout_summaries")
    if (sandbox.memoryVersion === "v2") {
      check(!fs.existsSync(memoryMd), "phase2", "v2 has no MEMORY.md")
      check(!fs.existsSync(path.join(sandbox.memories, "raw_memories.md")), "phase2", "v2 has no raw_memories.md")
    } else {
      check(fs.existsSync(memoryMd), "phase2", "MEMORY.md exists")
    }
    check(fs.existsSync(summaryMd), "phase2", "memory_summary.md exists")
    const summaryText = fs.existsSync(summaryMd) ? fs.readFileSync(summaryMd, "utf8") : ""
    check(summaryText.length > 0, "phase2", `memory_summary non-empty (${summaryText.length} chars)`)
    if (sandbox.memoryVersion === "v1") {
      check(summaryText.length < 20_000, "phase2", "memory_summary under 20k chars")
    }
    if (sandbox.memoryVersion === "v2") {
      check(summaryText.split(/\r?\n/, 1)[0] === "v1", "phase2", "v2 summary starts with v1")
      for (const heading of ["## User Profile", "## User preferences", "## General Tips", "## What's in Memory"]) {
        check(
          summaryText.split(/\r?\n/).some((line) => line.trim() === heading),
          "phase2",
          `v2 heading ${heading}`,
        )
      }
    }
    const rolloutFiles = fs.existsSync(rollouts) ? fs.readdirSync(rollouts).filter((f) => f.endsWith(".md")) : []
    check(rolloutFiles.length >= 1, "phase2", `rollout_summaries has md files (${rolloutFiles.length})`)

    const gitDir = path.join(sandbox.memories, ".git")
    check(fs.existsSync(gitDir), "phase2", "memories/.git baseline present")
    if (quota) {
      const hits = Object.fromEntries(quota.hits)
      log("fallback", `exhausted upstream requests ${JSON.stringify(hits)}`)
      for (const [model, phase] of [
        [EXHAUSTED_MODELS[0], "extraction"],
        [EXHAUSTED_MODELS[1], "consolidation"],
      ] as const) {
        check(
          (quota.hits.get(model) ?? 0) > 0,
          "fallback",
          `${phase} tried the exhausted model first, then succeeded on ${models.model}`,
        )
      }
    }
    // ----- Step 7: closed loop -----
    if (args.dualWrite) {
      await waitFor(
        "shadow pipeline consolidated",
        () => {
          const job = phase2Job(shadow)
          if (job?.status === "failed") throw new Error(`shadow phase2 failed: ${job.last_error}`)
          return phase2Consolidated(shadow)
        },
        { timeoutMs: args.phase2TimeoutMs, intervalMs: 3000 },
      )
      const shadowRows = stage1Rows(shadow).filter((row) => workIds.includes(row.session_id))
      check(shadowRows.length > 0, "dual", "same work sessions learned in shadow pipeline")
      if (shadow.memoryVersion === "v2") {
        check(
          shadowRows.every((row) => row.raw_memory === ""),
          "dual",
          "V2 extraction remains summary-only",
        )
        check(!fs.existsSync(path.join(shadow.memories, "MEMORY.md")), "dual", "V2 creates no V1 handbook")
      }
      const shadowNotes = path.join(shadow.memories, "extensions/ad_hoc/notes")
      check(
        !fs.existsSync(shadowNotes) || fs.readdirSync(shadowNotes).length === 0,
        "dual",
        "shadow learning came from extraction",
      )
    }
    if (serve.v2) {
      const tools = evidence.consolidationTools()
      for (const tool of tools) {
        if (!["read", "edit", "write", "patch", "glob", "grep"].includes(tool)) {
          throw new Error(`consolidator escaped file-tool allowlist: ${tool}`)
        }
      }
      check(tools.length > 0, "sandbox", `consolidator used only file tools (${tools.length} calls)`)
    }
    {
      const sid = await createSession(serve, sandbox, "e2e-closed-loop")
      const text = await promptSession(
        serve,
        sandbox,
        sid,
        "What did we work on in previous sessions in this project? Recall a specific implementation decision from memory; if unknown, say so.",
        { timeoutMs: 180_000 },
      )
      const hit =
        /csv|result type|readme|two-phase|memory plugin|typed rows/i.test(text) ||
        FACTS.some((f) => text.includes(f.fact.split(":")[0]!))
      check(hit, "loop", "new session sees consolidated memory")
      if (sandbox.memoryVersion === "v2") checkV2Injection(sid, "loop")
      if (!hit) console.error("closed-loop reply:", text.slice(0, 1500))
    }

    // ----- Step 8: citation (soft) -----
    if (!args.skipCitation) {
      const before = stage1Rows(sandbox).reduce((n, r) => n + (r.usage_count ?? 0), 0)
      const sid = await createSession(serve, sandbox, "e2e-cite")
      await promptSession(
        serve,
        sandbox,
        sid,
        `Tell me about previous work in this project. Cite memory sources using the required ${serve.v2 ? "fenced memory-citation" : "<memory-citation>"} block at the end if you used memory.`,
        { timeoutMs: 180_000 },
      )
      await sleep(2000)
      const after = stage1Rows(sandbox).reduce((n, r) => n + (r.usage_count ?? 0), 0)
      if (after > before) {
        log("cite", `OK — usage_count increased ${before} → ${after}`)
      } else {
        // Model-dependent; do not fail the suite.
        log("cite", `SKIP — usage_count unchanged (${after}); model may not have emitted citations`)
      }
    } else {
      log("cite", "skipped (--skip-citation)")
    }

    // Explicit requests are a second write path. Test only after the automatic
    // extraction loop, so an ad-hoc note cannot make a broken phase 1 look green.
    {
      const noteMarker = `E2E_EXPLICIT_${crypto.randomUUID()}`
      const sid = await createSession(serve, sandbox, "e2e-remember")
      await promptSession(
        serve,
        sandbox,
        sid,
        `Remember this for future sessions: the project deployment label is ${noteMarker}. Save it with memory_add_note, preserving the exact label.`,
      )
      const saved =
        fs.existsSync(noteDir) &&
        fs.readdirSync(noteDir).some((file) => fs.readFileSync(path.join(noteDir, file), "utf8").includes(noteMarker))
      check(saved, "remember", "explicit remember request persisted a durable note")
    }

    if (args.dualWrite && sandbox.memoryVersion === "v1") {
      // Restart the same isolated host with only the read-version changed.
      // No copying/conversion of memories: V2 must already contain its learning.
      await serve.stop()
      const configFile = path.join(sandbox.configHome, "opencode/opencode.json")
      const config = JSON.parse(fs.readFileSync(configFile, "utf8"))
      config.plugin[0][1].version = "v2"
      config.plugins[0].options.version = "v2"
      fs.writeFileSync(configFile, JSON.stringify(config, null, 2))
      serve = await startServe(sandbox)
      const oldId = workIds[0]!
      const freshId = await createSession(serve, sandbox, "e2e-v2-cutover")
      const usageBefore = new Map(stage1Rows(shadow).map((row) => [row.session_id, row.usage_count]))
      const reply = await promptSession(
        serve,
        sandbox,
        freshId,
        "What did we work on in previous sessions in this project? Use memory tools to check a relevant recap, recall a specific implementation decision, and cite the recap you read." +
          (serve.v2
            ? " Include the recap's session_id on the sessions: line of the fenced memory-citation block."
            : ""),
        { timeoutMs: 180_000 },
      )
      check(
        /000742|leading zero|LEDGER_NEGATIVE_AMOUNT|bun test/i.test(reply),
        "cutover",
        "fresh session recalls learned V2 implementation decisions",
      )
      checkV2Injection(freshId, "cutover")
      const meta = path.join(sandbox.opencodeData, "memory.db")
      const versions = sqlAll<{ session_id: string; version: string }>(
        meta,
        "SELECT session_id, version FROM memory_session_versions WHERE session_id IN (?, ?)",
        [oldId, freshId],
      )
      check(
        versions.some((row) => row.session_id === oldId && row.version === "v1"),
        "cutover",
        "existing session retains V1 namespace",
      )
      check(
        versions.some((row) => row.session_id === freshId && row.version === "v2"),
        "cutover",
        "new session reads V2 namespace",
      )
      // OpenCode 1 strips citations before returning the reply. OpenCode 2 keeps
      // the block, but session.wait does not wait for plugin event subscribers.
      const citedIds = new Set(serve.v2 ? extractCitedSessionIds(reply) : usageBefore.keys())
      if (![...citedIds].some((id) => usageBefore.has(id))) {
        throw new Error("cutover reply did not cite a stored V2 recap")
      }
      await waitFor(
        "V2 recap citation credit",
        () =>
          stage1Rows(shadow).some((row) => {
            const before = usageBefore.get(row.session_id)
            return before !== undefined && citedIds.has(row.session_id) && row.usage_count > before
          }),
        { timeoutMs: 10_000, intervalMs: 100 },
      )
      log("cutover", "OK — V2 recap citation credited to V2")
      if (serve.v2) {
        const status = await api(
          serve,
          sandbox,
          "POST",
          "/api/rpc/opencode-codex-memory/status",
          {
            input: { sessionID: freshId, minConsolidatedThreads: 1 },
          },
          { "location[directory]": sandbox.project },
        )
        const state = (status.json as { output?: { v2Ready?: boolean; version?: string } })?.output
        check(
          state?.v2Ready === true && state.version === "v2",
          "cutover",
          "readiness RPC confirms successfully warmed V2",
        )
      }
    }

    // Oversize is valid on disk. Exercise the bounded native read path on both
    // hosts after V2 learning/cutover, then restore the consolidated artifact.
    if (sandbox.memoryVersion === "v2" || args.dualWrite) {
      const target = sandbox.memoryVersion === "v2" ? sandbox : shadow
      const file = path.join(target.memories, "memory_summary.md")
      const original = fs.readFileSync(file, "utf8")
      const head = "E2E_OVERSIZED_HEAD"
      const tailMarker = "E2E_OVERSIZED_TAIL"
      const middle = `E2E_OVERSIZED_MIDDLE_${crypto.randomUUID()}`
      const oversized =
        original.replace(/^(v1\r?\n)/, `$1${head}\n`) +
        "\n" +
        "ö".repeat(12_000) +
        "\n" +
        middle +
        "\n" +
        "ö".repeat(12_000) +
        "\n" +
        tailMarker +
        "\n"
      const middleLine = oversized.split("\n").indexOf(middle) + 1
      check(
        oversized.length > 20_000 && Buffer.byteLength(oversized) > 10_000,
        "oversize",
        "fixture exceeds both old disk-size gates",
      )
      try {
        fs.writeFileSync(file, oversized)
        const sid = await createSession(serve, sandbox, "e2e-v2-oversized-summary")
        await promptSession(serve, sandbox, sid, "Reply exactly: ok. Do not call tools.")
        const reply = await promptSession(
          serve,
          sandbox,
          sid,
          `Call memory_read with path="memory_summary.md", line_offset=${middleLine}, max_lines=1. Return that line's full text.`,
        )
        const captured = checkV2Injection(sid, "oversize")
        check(
          captured.every(
            (text) =>
              text.includes(head) &&
              text.endsWith(tailMarker) &&
              text.includes("[...truncated...]") &&
              !text.includes(middle) &&
              !text.includes("\uFFFD"),
          ),
          "oversize",
          "head/tail survive UTF-8-safe truncation; middle stays off the injection",
        )
        check(
          captured.length >= 2 && captured.every((text) => text === captured[0]),
          "oversize",
          "follow-up injection remains cache-stable",
        )
        check(reply.includes(middle), "oversize", "native memory_read retrieves the discarded middle")
        check(
          fs.readFileSync(file, "utf8") === oversized,
          "oversize",
          "injection leaves the full disk summary unchanged",
        )
      } finally {
        fs.writeFileSync(file, original)
      }
    }

    // ----- Step 9: reset -----
    if (!args.skipReset) {
      // Belt-and-suspenders: wait out any late consolidator so memory_reset
      // is not refused with "consolidation is currently running".
      await waitFor(
        "phase2 idle before reset",
        () => {
          return targets.every((target) => phase2Job(target)?.status !== "running")
        },
        { timeoutMs: 120_000, intervalMs: 2000 },
      ).catch(() => {
        log("reset", `warning: phase2 still ${phase2Job(sandbox)?.status ?? "missing"} before reset attempt`)
      })

      let resetReply: string
      if (serve.v2) {
        // V2 exposes reset through the panel RPC, never as a model tool.
        const reset = await api(
          serve,
          sandbox,
          "POST",
          "/api/rpc/opencode-codex-memory/resetMemory",
          {
            input: { confirm: true },
          },
          { "location[directory]": sandbox.project },
        )
        const result = (reset.json as { output?: { ok?: boolean; message?: string } })?.output
        resetReply = result?.message ?? reset.text
        check(reset.status === 200 && result?.ok === true, "reset", `panel reset: ${resetReply}`)
      } else {
        const sid = await createSession(serve, sandbox, "e2e-reset")
        const approval = `I explicitly approve resetting both disposable test memory stores under ${sandbox.opencodeData}. These are isolated test data, not my normal memory. Call memory_reset with confirm=true now. After the tool returns, reply RESET_DONE.`
        resetReply = await promptSession(serve, sandbox, sid, approval, { timeoutMs: 180_000 })
        // One retry after an in-flight refusal or an extra model confirmation.
        const refused = /consolidation is currently running|Reset refused|Reset aborted/i.test(resetReply)
        if (refused || targets.some((target) => stage1Rows(target).length > 0)) {
          log("reset", "reset not completed — confirming approval and retrying once")
          if (refused) await sleep(15_000)
          resetReply = await promptSession(serve, sandbox, sid, `Yes, I confirm that approval. ${approval}`, {
            timeoutMs: 180_000,
          })
        }
      }
      await sleep(1000)
      const left = fs.existsSync(sandbox.memories)
        ? fs.readdirSync(sandbox.memories).filter((n) => n !== "." && n !== "..")
        : []
      const stage1Left = stage1Rows(sandbox).length
      check(left.length === 0, "reset", `memories/ empty (entries: ${left.join(",") || "none"})`)
      check(stage1Left === 0, "reset", `stage1_outputs empty (count=${stage1Left})`)
      if (left.length > 0 || stage1Left > 0) {
        console.error("reset reply:", resetReply.slice(0, 800))
      }
      if (args.dualWrite) {
        check(stage1Rows(shadow).length === 0, "reset", "shadow stage1 outputs empty")
        check(
          !fs.existsSync(shadow.memories) || fs.readdirSync(shadow.memories).length === 0,
          "reset",
          "shadow workspace empty",
        )
        const progress = sqlAll<{ max_thread_count: number }>(
          memoryDbPath(shadow),
          "SELECT max_thread_count FROM consolidation_progress WHERE singleton=1",
        )[0]?.max_thread_count
        check(progress === 0, "reset", "shadow readiness progress reset")
      }
    } else {
      log("reset", "skipped (--skip-reset)")
    }

    if (failures > 0) {
      console.error(`\ne2e: FAIL — ${failures} check(s) failed`)
      console.error(`sandbox: ${sandbox.root}`)
      console.error(`serve log: ${serve.logPath}`)
      sandbox.keep = true
      process.exitCode = 1
      return
    }
    console.log("\ne2e: OK — write pipeline green against official opencode")
  } catch (e) {
    console.error("e2e: error:", e)
    if (serve) console.error("serve log tail:\n", tail(serve.logPath, 60))
    console.error(`sandbox: ${sandbox.root}`)
    // Keep sandbox on hard failure for diagnosis.
    sandbox.keep = true
    process.exitCode = 2
  } finally {
    if (serve) await serve.stop().catch(() => {})
    quota?.stop()
    sandbox.cleanup()
  }
}

main()
