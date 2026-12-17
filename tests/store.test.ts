import { describe, it, expect, beforeEach, afterEach } from "bun:test"
import fs from "fs"
import path from "path"
import os from "os"

const TEST_ROOT = path.join(os.tmpdir(), `opencode-codex-memory-store-${process.pid}-${Date.now()}`)

beforeEach(() => {
  fs.mkdirSync(TEST_ROOT, { recursive: true })
  process.env.OPENCODE_CODEX_MEMORY_TEST_ROOT = TEST_ROOT
  const { closeDb } = require("../src/db.js")
  closeDb()
})
afterEach(() => {
  const { closeDb } = require("../src/db.js")
  closeDb()
  const { applyPluginOptions } = require("../src/options-runtime.js")
  applyPluginOptions({})
  delete process.env.OPENCODE_CODEX_MEMORY_TEST_ROOT
  try {
    fs.rmSync(TEST_ROOT, { recursive: true, force: true })
  } catch {}
})

function sessions(...ids: string[]) {
  return ids.map((id) => ({ id, updated_at: 1000 }))
}

function claimedIds(claims: Array<{ sessionId: string }>): string[] {
  return claims.map((c) => c.sessionId)
}

/** Claims a single session and returns its ownership token (throws if not claimed). */
function claimOne(store: any, id: string, updatedAt = 1000): string {
  const claims = store.claimStage1Jobs([{ id, updated_at: updatedAt }])
  if (claims.length !== 1) throw new Error(`expected to claim ${id}`)
  return claims[0].ownershipToken
}

describe("MemoryStore stage1", () => {
  it("claims jobs and dedupes by session", () => {
    const { MemoryStore } = require("../src/store.js")
    const store = new MemoryStore()
    const claimed = store.claimStage1Jobs(sessions("s1", "s2", "s1"))
    expect(claimedIds(claimed)).toEqual(["s1", "s2"])
    // Per-claim ownership tokens (codex uses a fresh UUID per claim).
    expect(claimed[0].ownershipToken).not.toBe(claimed[1].ownershipToken)
  })

  it("defaults the claim cap to codex's max_rollouts_per_startup default (2)", () => {
    const { MemoryStore } = require("../src/store.js")
    const store = new MemoryStore()
    const many = Array.from({ length: 10 }, (_, i) => ({ id: `s${i}`, updated_at: 1000 }))
    const claimed = store.claimStage1Jobs(many)
    expect(claimed.length).toBe(2)
  })

  it("uses maxClaimed as the running-jobs cap like codex max_running_jobs", () => {
    const { MemoryStore } = require("../src/store.js")
    const store = new MemoryStore()
    const many = Array.from({ length: 6 }, (_, i) => ({ id: `s${i}`, updated_at: 1000 }))
    const claimed = store.claimStage1Jobs(many, undefined, 2)
    expect(claimed.length).toBe(2)
    // Jobs still running: a second pass cannot exceed the cap either.
    expect(store.claimStage1Jobs(many, undefined, 2).length).toBe(0)
  })

  it("enforces the running-jobs cap across separate DB connections", () => {
    // Regression for the multi-instance extraction storm: every opencode
    // instance (TUI, web panel, per-project) loads the plugin and runs its
    // own phase-1 pass, so the cap must hold via memory.db, not process state.
    const { MemoryStore } = require("../src/store.js")
    const { memoryDbPath } = require("../src/paths.js")
    const { Database } = require("bun:sqlite")
    const many = Array.from({ length: 6 }, (_, i) => ({ id: `s${i}`, updated_at: 1000 }))
    const storeA = new MemoryStore()
    expect(storeA.claimStage1Jobs(many, undefined, 2).length).toBe(2)
    const dbB = new Database(memoryDbPath(), { readwrite: true })
    dbB.run("PRAGMA busy_timeout=5000")
    try {
      const storeB = new MemoryStore(dbB)
      expect(storeB.claimStage1Jobs(many, undefined, 2).length).toBe(0)
    } finally {
      dbB.close()
    }
  })

  it("claims above the execution concurrency when maxClaimed allows (codex claims up to 128)", () => {
    // codex claims up to max_rollouts_per_startup (clamp 1-128) and only the
    // EXECUTION runs 8-wide (buffer_unordered); the claim count must not be
    // silently capped at STAGE1_CONCURRENCY.
    const { MemoryStore, STAGE1_CONCURRENCY } = require("../src/store.js")
    const store = new MemoryStore()
    const many = Array.from({ length: STAGE1_CONCURRENCY + 5 }, (_, i) => ({ id: `s${i}`, updated_at: 1000 }))
    const claimed = store.claimStage1Jobs(many, undefined, STAGE1_CONCURRENCY + 5)
    expect(claimed.length).toBe(STAGE1_CONCURRENCY + 5)
  })

  it("reclaims a running job once its lease expires", () => {
    const { MemoryStore } = require("../src/store.js")
    const { openDb } = require("../src/db.js")
    const store = new MemoryStore()
    expect(claimedIds(store.claimStage1Jobs(sessions("s1")))).toEqual(["s1"])
    expect(store.claimStage1Jobs(sessions("s1"))).toEqual([])
    openDb().prepare("UPDATE memory_jobs SET lease_until = 1 WHERE job_key = 's1'").run()
    expect(claimedIds(store.claimStage1Jobs(sessions("s1")))).toEqual(["s1"])
  })

  it("reclaims a done job only when the session has newer activity", () => {
    const { MemoryStore } = require("../src/store.js")
    const store = new MemoryStore()
    const token = claimOne(store, "s1")
    store.markStage1Succeeded("s1", token, {
      session_id: "s1",
      source_updated_at: 1000,
      raw_memory: "r",
      rollout_summary: "s",
      rollout_slug: null,
      generated_at: 1000,
    })
    expect(store.claimStage1Jobs([{ id: "s1", updated_at: 1000 }])).toEqual([])
    expect(claimedIds(store.claimStage1Jobs([{ id: "s1", updated_at: 2000 }]))).toEqual(["s1"])
  })

  it("marks succeeded and stores output", () => {
    const { MemoryStore } = require("../src/store.js")
    const { openDb } = require("../src/db.js")
    const store = new MemoryStore()
    const token = claimOne(store, "s1")
    store.markStage1Succeeded("s1", token, {
      session_id: "s1",
      source_updated_at: 1000,
      raw_memory: "raw",
      rollout_summary: "sum",
      rollout_slug: "slug",
      generated_at: 1000,
    })
    const outs = store.stage1Outputs() as Array<{ session_id: string; usage_count: number }>
    expect(outs.length).toBe(1)
    expect(outs[0].session_id).toBe("s1")
    expect(outs[0].usage_count).toBe(0)
    const phase2 = openDb()
      .prepare("SELECT status, input_watermark FROM memory_jobs WHERE kind='memory_consolidate_global'")
      .get() as { status: string; input_watermark: number }
    expect(phase2).toEqual({ status: "pending", input_watermark: 1000 })
  })

  it("advances the phase-2 watermark for every changed stage-1 output", () => {
    const { MemoryStore } = require("../src/store.js")
    const { openDb } = require("../src/db.js")
    const store = new MemoryStore()
    for (const [id, watermark] of [
      ["newer", 2000],
      ["older", 1000],
    ] as const) {
      const token = claimOne(store, id, watermark)
      store.markStage1Succeeded(id, token, {
        session_id: id,
        source_updated_at: watermark,
        raw_memory: "raw",
        rollout_summary: "sum",
        rollout_slug: null,
        generated_at: watermark,
      })
    }
    const phase2 = openDb()
      .prepare("SELECT status, input_watermark FROM memory_jobs WHERE kind='memory_consolidate_global'")
      .get() as { status: string; input_watermark: number }
    expect(phase2).toEqual({ status: "pending", input_watermark: 2001 })
  })

  it("a stale ownership token cannot finalize a re-claimed job or clobber its output", () => {
    const { MemoryStore } = require("../src/store.js")
    const { openDb } = require("../src/db.js")
    const store = new MemoryStore()
    const staleToken = claimOne(store, "s1")
    // Lease expires; another worker re-claims the job.
    openDb().prepare("UPDATE memory_jobs SET lease_until = 1 WHERE job_key = 's1'").run()
    const newToken = claimOne(store, "s1")
    expect(newToken).not.toBe(staleToken)
    // Zombie worker finishes late: all finalizers must be no-ops.
    store.markStage1Succeeded("s1", staleToken, {
      session_id: "s1",
      source_updated_at: 999,
      raw_memory: "zombie",
      rollout_summary: "z",
      rollout_slug: null,
      generated_at: 999,
    })
    expect(store.stage1Outputs().length).toBe(0)
    store.markStage1Failed("s1", staleToken, "zombie boom")
    store.markStage1SucceededNoOutput("s1", staleToken, 999)
    const job = openDb().prepare("SELECT status FROM memory_jobs WHERE job_key='s1'").get() as { status: string }
    expect(job.status).toBe("running")
    // The rightful owner can still finalize.
    store.markStage1Succeeded("s1", newToken, {
      session_id: "s1",
      source_updated_at: 1000,
      raw_memory: "real",
      rollout_summary: "r",
      rollout_slug: null,
      generated_at: 1000,
    })
    const outs = store.stage1Outputs() as Array<{ raw_memory: string }>
    expect(outs[0].raw_memory).toBe("real")
  })

  it("upsert keeps a strictly newer output but refreshes an equal watermark", () => {
    const { MemoryStore } = require("../src/store.js")
    const store = new MemoryStore()
    const base = { session_id: "s1", rollout_slug: null, rollout_summary: "s" }
    expect(store.upsertStage1Output({ ...base, source_updated_at: 2000, raw_memory: "v2", generated_at: 2000 })).toBe(
      true,
    )
    // Older watermark loses.
    expect(store.upsertStage1Output({ ...base, source_updated_at: 1000, raw_memory: "v1", generated_at: 1000 })).toBe(
      false,
    )
    // Equal watermark replaces (codex uses >=): re-extraction refreshes content.
    expect(store.upsertStage1Output({ ...base, source_updated_at: 2000, raw_memory: "v2b", generated_at: 2001 })).toBe(
      true,
    )
    const outs = store.stage1Outputs() as Array<{ raw_memory: string }>
    expect(outs[0].raw_memory).toBe("v2b")
  })

  it("records usage and increments counters", () => {
    const { MemoryStore } = require("../src/store.js")
    const store = new MemoryStore()
    const claims = store.claimStage1Jobs(sessions("s1", "s2"))
    for (const c of claims) {
      store.markStage1Succeeded(c.sessionId, c.ownershipToken, {
        session_id: c.sessionId,
        source_updated_at: 1,
        raw_memory: "r",
        rollout_summary: "s",
        rollout_slug: null,
        generated_at: 1,
      })
    }
    store.recordUsage(["s1", "s1", "s2"])
    const outs = store.stage1Outputs() as Array<{ session_id: string; usage_count: number }>
    expect(outs.find((o) => o.session_id === "s1")!.usage_count).toBe(2)
    expect(outs.find((o) => o.session_id === "s2")!.usage_count).toBe(1)
  })

  it("durably dedupes citation usage by assistant message and cited session", () => {
    const { MemoryStore } = require("../src/store.js") as typeof import("../src/store.js")
    const store = new MemoryStore()
    store.upsertStage1Output({
      session_id: "s1",
      source_updated_at: 1,
      raw_memory: "m1",
      rollout_summary: "s",
      rollout_slug: null,
      generated_at: 1,
    })
    store.upsertStage1Output({
      session_id: "s2",
      source_updated_at: 1,
      raw_memory: "m2",
      rollout_summary: "s",
      rollout_slug: null,
      generated_at: 1,
    })
    expect(store.recordUsageOnce("main", "assistant-1", ["s1", "s1", "s2"])).toEqual(["s1", "s2"])
    expect(store.recordUsageOnce("main", "assistant-1", ["s1", "s2"])).toEqual([])
    expect(
      store
        .stage1Outputs()
        .map((o) => [o.session_id, o.usage_count])
        .sort(),
    ).toEqual([
      ["s1", 1],
      ["s2", 1],
    ])
  })

  it("does not consume citation dedupe before an output exists", () => {
    const { MemoryStore } = require("../src/store.js")
    const { openDb } = require("../src/db.js")
    const store = new MemoryStore()
    expect(store.recordUsageOnce("main", "assistant-1", ["later"])).toEqual([])
    const ledger = openDb().prepare("SELECT COUNT(*) AS c FROM memory_citation_usage").get() as { c: number }
    expect(ledger.c).toBe(0)

    store.upsertStage1Output({
      session_id: "later",
      source_updated_at: 1,
      raw_memory: "m",
      rollout_summary: "s",
      rollout_slug: null,
      generated_at: 1,
    })
    expect(store.recordUsageOnce("main", "assistant-1", ["later"])).toEqual(["later"])
    expect(store.stage1Outputs()[0].usage_count).toBe(1)
  })

  it("marks failed, decrements retry_remaining, and clears the lease", () => {
    const { MemoryStore } = require("../src/store.js")
    const store = new MemoryStore()
    const token = claimOne(store, "s1")
    store.markStage1Failed("s1", token, "boom")
    const { openDb } = require("../src/db.js")
    const db = openDb()
    const job = db
      .prepare(
        "SELECT status, retry_remaining, lease_until FROM memory_jobs WHERE kind='memory_stage1' AND job_key='s1'",
      )
      .get()
    expect(job.status).toBe("pending")
    expect(job.retry_remaining).toBeLessThan(3)
    expect(job.lease_until).toBeNull()
  })

  it("releaseStage1OnShutdown clears the lease without burning a retry", () => {
    const { MemoryStore, DEFAULT_RETRY_REMAINING } = require("../src/store.js")
    const { openDb } = require("../src/db.js")
    const store = new MemoryStore()
    const token = claimOne(store, "s1")
    store.releaseStage1OnShutdown("s1", token)
    const job = openDb()
      .prepare(
        "SELECT status, retry_remaining, lease_until, retry_at, last_error FROM memory_jobs WHERE kind='memory_stage1' AND job_key='s1'",
      )
      .get() as {
      status: string
      retry_remaining: number
      lease_until: number | null
      retry_at: number | null
      last_error: string
    }
    expect(job.status).toBe("pending")
    expect(job.retry_remaining).toBe(DEFAULT_RETRY_REMAINING)
    expect(job.lease_until).toBeNull()
    expect(job.retry_at).toBeNull()
    expect(job.last_error).toContain("shutting down")
    // Immediately reclaimable after reload.
    expect(claimedIds(store.claimStage1Jobs([{ id: "s1", updated_at: 1 }]))).toEqual(["s1"])
  })

  it("finalizes a failed job even when the rejection was not an Error", () => {
    const { MemoryStore } = require("../src/store.js")
    const { openDb } = require("../src/db.js")
    const store = new MemoryStore()
    const token = claimOne(store, "s1")
    store.markStage1Failed("s1", token, Object.create(null))
    const job = openDb()
      .prepare("SELECT status, lease_until, last_error FROM memory_jobs WHERE kind='memory_stage1' AND job_key='s1'")
      .get() as { status: string; lease_until: number | null; last_error: string }
    expect(job.status).toBe("pending")
    expect(job.lease_until).toBeNull()
    expect(job.last_error).toBe("unknown error")
  })

  it("blocks retry during backoff but lets newer session activity reset exhausted retries", () => {
    const { MemoryStore } = require("../src/store.js")
    const { openDb } = require("../src/db.js")
    const store = new MemoryStore()
    // A fresh failure sits in retry backoff: the same watermark cannot reclaim.
    let token = claimOne(store, "s1")
    store.markStage1Failed("s1", token, "boom 0")
    expect(store.claimStage1Jobs([{ id: "s1", updated_at: 1000 }])).toEqual([])
    // Exhaust the remaining retries (simulate elapsed backoff between attempts).
    for (let i = 1; i < 3; i++) {
      openDb().prepare("UPDATE memory_jobs SET retry_at = 1 WHERE job_key='s1'").run()
      token = claimOne(store, "s1")
      store.markStage1Failed("s1", token, `boom ${i}`)
    }
    // Retries exhausted: even with backoff elapsed, the same watermark cannot claim.
    openDb().prepare("UPDATE memory_jobs SET retry_at = 1 WHERE job_key='s1'").run()
    expect(store.claimStage1Jobs([{ id: "s1", updated_at: 1000 }])).toEqual([])
    // Newer session activity overrides backoff and resets retries.
    expect(claimedIds(store.claimStage1Jobs([{ id: "s1", updated_at: 2000 }]))).toEqual(["s1"])
    const job = openDb().prepare("SELECT retry_remaining FROM memory_jobs WHERE job_key='s1'").get()
    expect(job.retry_remaining).toBe(3)
  })

  it("quota failures stay pending and do not burn retries", () => {
    const { MemoryStore, DEFAULT_RETRY_REMAINING } = require("../src/store.js")
    const { openDb } = require("../src/db.js")
    const store = new MemoryStore()
    const token = claimOne(store, "s1")
    store.markStage1Failed("s1", token, "sub-agent prompt failed (APIError): The usage limit has been reached")
    const job = openDb()
      .prepare(
        "SELECT status, retry_remaining, retry_at, lease_until FROM memory_jobs WHERE kind='memory_stage1' AND job_key='s1'",
      )
      .get() as { status: string; retry_remaining: number; retry_at: number | null; lease_until: number | null }
    expect(job.status).toBe("pending")
    expect(job.retry_remaining).toBe(DEFAULT_RETRY_REMAINING)
    expect(job.lease_until).toBeNull()
    expect(job.retry_at).toBeGreaterThan(Math.floor(Date.now() / 1000))
    expect(store.claimStage1Jobs([{ id: "s1", updated_at: 1000 }])).toEqual([])
    openDb().prepare("UPDATE memory_jobs SET retry_at = 1 WHERE job_key='s1'").run()
    expect(claimedIds(store.claimStage1Jobs([{ id: "s1", updated_at: 1000 }]))).toEqual(["s1"])
  })

  it("repeated quota failures never exhaust the retry budget", () => {
    const { MemoryStore, DEFAULT_RETRY_REMAINING } = require("../src/store.js")
    const { openDb } = require("../src/db.js")
    const store = new MemoryStore()
    for (let i = 0; i < 5; i++) {
      const token = claimOne(store, "s1")
      store.markStage1Failed("s1", token, "The usage limit has been reached")
      openDb().prepare("UPDATE memory_jobs SET retry_at = 1 WHERE job_key='s1'").run()
    }
    expect(claimedIds(store.claimStage1Jobs([{ id: "s1", updated_at: 1000 }]))).toEqual(["s1"])
    const job = openDb().prepare("SELECT status, retry_remaining FROM memory_jobs WHERE job_key='s1'").get()
    expect(job.status).toBe("running")
    expect(job.retry_remaining).toBe(DEFAULT_RETRY_REMAINING)
  })

  it("requeues exhausted quota jobs without new session activity", () => {
    const { MemoryStore, DEFAULT_RETRY_REMAINING } = require("../src/store.js")
    const { openDb } = require("../src/db.js")
    const store = new MemoryStore()
    let token = claimOne(store, "quota")
    store.markStage1Failed("quota", token, "boom 0")
    for (let i = 1; i < 3; i++) {
      openDb().prepare("UPDATE memory_jobs SET retry_at = 1 WHERE job_key='quota'").run()
      token = claimOne(store, "quota")
      store.markStage1Failed("quota", token, `boom ${i}`)
    }
    openDb()
      .prepare("UPDATE memory_jobs SET last_error=?, retry_at=1 WHERE job_key='quota'")
      .run("sub-agent prompt failed (APIError): The usage limit has been reached")
    token = claimOne(store, "perm")
    store.markStage1Failed("perm", token, "malformed transcript")
    for (let i = 1; i < 3; i++) {
      openDb().prepare("UPDATE memory_jobs SET retry_at = 1 WHERE job_key='perm'").run()
      token = claimOne(store, "perm")
      store.markStage1Failed("perm", token, "malformed transcript")
    }
    openDb().prepare("UPDATE memory_jobs SET retry_at = 1 WHERE job_key='perm'").run()

    expect(store.requeueExhaustedProviderCapacityJobs()).toBe(1)
    expect(claimedIds(store.claimStage1Jobs([{ id: "quota", updated_at: 1000 }]))).toEqual(["quota"])
    expect(store.claimStage1Jobs([{ id: "perm", updated_at: 1000 }])).toEqual([])
    const quota = openDb().prepare("SELECT retry_remaining FROM memory_jobs WHERE job_key='quota'").get()
    expect(quota.retry_remaining).toBe(DEFAULT_RETRY_REMAINING)
  })

  it("inspect snapshot distinguishes backoff, quota, and other exhausted failures", () => {
    const { MemoryStore } = require("../src/store.js")
    const { openDb } = require("../src/db.js")
    const store = new MemoryStore()
    const quotaToken = claimOne(store, "quota")
    store.markStage1Failed("quota", quotaToken, "The usage limit has been reached")
    let permToken = claimOne(store, "perm")
    store.markStage1Failed("perm", permToken, "boom 0")
    for (let i = 1; i < 3; i++) {
      openDb().prepare("UPDATE memory_jobs SET retry_at = 1 WHERE job_key='perm'").run()
      permToken = claimOne(store, "perm")
      store.markStage1Failed("perm", permToken, `boom ${i}`)
    }
    const snap = store.stage1JobSnapshot()
    expect(snap.by_failure_class.provider_capacity).toBe(1)
    expect(snap.by_failure_class.backoff).toBe(0)
    expect(snap.by_failure_class.other_exhausted).toBe(1)
    expect(snap.by_failure_class.due).toBe(0)
    expect(snap.stale_exhausted).toBe(0)
    expect(snap.latest_capacity).toMatchObject({ session_id: "quota", failure_class: "provider_capacity" })
    expect(snap.recent_errors.some((e: { session_id: string }) => e.session_id === "perm")).toBe(true)
  })

  it("classifies pending jobs with a past retry_at as due", () => {
    const { MemoryStore } = require("../src/store.js")
    const { openDb } = require("../src/db.js")
    const store = new MemoryStore()
    const token = claimOne(store, "ses_due")
    store.markStage1Failed("ses_due", token, "extraction response contained no JSON object")
    openDb().prepare("UPDATE memory_jobs SET retry_at = 1 WHERE job_key='ses_due'").run()
    const snap = store.stage1JobSnapshot()
    expect(snap.by_failure_class.due).toBe(1)
    expect(snap.recent_errors[0]).toEqual(expect.objectContaining({ session_id: "ses_due", failure_class: "due" }))
  })

  it("omits exhausted jobs older than the stale cutoff from recent_errors", () => {
    const { MemoryStore } = require("../src/store.js")
    const { openDb } = require("../src/db.js")
    const store = new MemoryStore()
    let permToken = claimOne(store, "perm_old")
    store.markStage1Failed("perm_old", permToken, "boom 0")
    for (let i = 1; i < 3; i++) {
      openDb().prepare("UPDATE memory_jobs SET retry_at = 1 WHERE job_key='perm_old'").run()
      permToken = claimOne(store, "perm_old")
      store.markStage1Failed("perm_old", permToken, `boom ${i}`)
    }
    openDb().prepare("UPDATE memory_jobs SET finished_at = 1 WHERE job_key='perm_old'").run()
    const dueToken = claimOne(store, "ses_due")
    store.markStage1Failed("ses_due", dueToken, "extraction response contained no JSON object")
    openDb().prepare("UPDATE memory_jobs SET retry_at = 1 WHERE job_key='ses_due'").run()

    const staleBefore = Math.floor(Date.now() / 1000) - 10 * 86_400
    const snap = store.stage1JobSnapshot(staleBefore)
    expect(snap.by_failure_class.other_exhausted).toBe(1)
    expect(snap.stale_exhausted).toBe(1)
    expect(snap.by_failure_class.due).toBe(1)
    expect(snap.recent_errors.map((e: { session_id: string }) => e.session_id)).toEqual(["ses_due"])
  })

  it("markStage1SucceededNoOutput finishes the job and drops the output row", () => {
    const { MemoryStore } = require("../src/store.js")
    const { openDb } = require("../src/db.js")
    const store = new MemoryStore()
    let token = claimOne(store, "s1")
    store.markStage1Succeeded("s1", token, {
      session_id: "s1",
      source_updated_at: 500,
      raw_memory: "r",
      rollout_summary: "s",
      rollout_slug: null,
      generated_at: 500,
    })
    const phase2Claim = store.claimGlobalPhase2Job()
    if (phase2Claim.type !== "claimed") throw new Error("expected phase2 claim")
    store.markPhase2Succeeded(phase2Claim.ownershipToken)
    token = claimOne(store, "s1")
    store.markStage1SucceededNoOutput("s1", token, 1000)
    expect(store.stage1Outputs().length).toBe(0)
    expect(store.claimStage1Jobs([{ id: "s1", updated_at: 1000 }])).toEqual([])
    const phase2 = openDb()
      .prepare("SELECT status, input_watermark FROM memory_jobs WHERE kind='memory_consolidate_global'")
      .get() as { status: string; input_watermark: number }
    expect(phase2).toEqual({ status: "pending", input_watermark: 1000 })
  })

  it("does not enqueue phase 2 when no-output removed nothing", () => {
    const { MemoryStore } = require("../src/store.js")
    const { openDb } = require("../src/db.js")
    const store = new MemoryStore()
    const token = claimOne(store, "s1")
    store.markStage1SucceededNoOutput("s1", token, 1000)
    const phase2 = openDb().prepare("SELECT 1 FROM memory_jobs WHERE kind='memory_consolidate_global'").get()
    expect(phase2).toBeNull()
  })
})

describe("MemoryStore phase2", () => {
  it("claims the singleton global job once", () => {
    const { MemoryStore } = require("../src/store.js")
    const store = new MemoryStore()
    const a = store.claimGlobalPhase2Job()
    const b = store.claimGlobalPhase2Job()
    expect(a.type).toBe("claimed")
    expect(b.type).toBe("skipped_running")
  })

  it("re-queues consolidation past a retry backoff when a consumed session is polluted", () => {
    const { MemoryStore } = require("../src/store.js")
    const store = new MemoryStore()
    const output = {
      session_id: "ses_sel",
      source_updated_at: 1000,
      raw_memory: "m",
      rollout_summary: "s",
      rollout_slug: null,
      generated_at: 1000,
    }
    store.upsertStage1Output(output)
    store.upsertStage1Output({ ...output, session_id: "ses_unsel" })
    const first = store.claimGlobalPhase2Job({ bypassCooldown: true })
    if (first.type !== "claimed") throw new Error("expected claimed")
    store.markPhase2Succeeded(first.ownershipToken, [output])
    const retry = store.claimGlobalPhase2Job({ bypassCooldown: true })
    if (retry.type !== "claimed") throw new Error("expected claimed")
    store.markPhase2Failed(retry.ownershipToken, "boom")
    const backoff = store.phase2JobSnapshot()?.retry_at
    expect(backoff).not.toBeNull()
    store.markPolluted("ses_unsel")
    expect(store.phase2JobSnapshot()?.retry_at).toBe(backoff)
    store.markPolluted("ses_sel")
    expect(store.phase2JobSnapshot()).toMatchObject({ status: "pending", retry_at: null })
  })

  it("keeps a running lease owned by a live pid", () => {
    const { MemoryStore } = require("../src/store.js")
    const store = new MemoryStore()
    const claim = store.claimGlobalPhase2Job()
    expect(claim.type).toBe("claimed")
    expect(claim.workerId.startsWith(`pid:${process.pid}@${require("os").hostname()}:`)).toBe(true)
    expect(store.releaseOrphanedPhase2Job()).toBe(false)
    expect(store.claimGlobalPhase2Job().type).toBe("skipped_running")
  })

  it("releases a running lease whose owning pid is dead once its heartbeat is stale", () => {
    const { MemoryStore, PHASE2_LEASE_SECONDS, PHASE2_HEARTBEAT_SECONDS } = require("../src/store.js")
    const os = require("os")
    const store = new MemoryStore()
    const claim = store.claimGlobalPhase2Job()
    if (claim.type !== "claimed") throw new Error("expected claimed")
    const setOwner = (workerId: string, leaseUntil: number) =>
      (store as any).db
        .prepare(
          "UPDATE memory_jobs SET worker_id=?, lease_until=? WHERE kind='memory_consolidate_global' AND job_key='global'",
        )
        .run(workerId, leaseUntil)
    const now = Math.floor(Date.now() / 1000)
    // Rewrite the owner to a pid that cannot exist (max pid on macOS/Linux is far lower).
    // A fresh heartbeat may belong to a live owner in another pid namespace.
    setOwner(`pid:2147483000@${os.hostname()}:dead`, now + PHASE2_LEASE_SECONDS)
    expect(store.releaseOrphanedPhase2Job()).toBe(false)
    // Another host's pid says nothing about liveness.
    const stale = now + PHASE2_LEASE_SECONDS - 4 * PHASE2_HEARTBEAT_SECONDS
    setOwner("pid:2147483000@elsewhere.invalid:dead", stale)
    expect(store.releaseOrphanedPhase2Job()).toBe(false)
    setOwner(`pid:2147483000@${os.hostname()}:dead`, stale)
    expect(store.releaseOrphanedPhase2Job()).toBe(true)
    const snap = store.phase2JobSnapshot()
    expect(snap?.status).toBe("pending")
    expect(snap?.lease_until).toBeNull()
    expect(snap?.last_error).toContain("2147483000")
    expect(store.claimGlobalPhase2Job().type).toBe("claimed")
  })

  it("still releases stale legacy pid-only tags", () => {
    const { MemoryStore } = require("../src/store.js")
    const store = new MemoryStore()
    const claim = store.claimGlobalPhase2Job()
    if (claim.type !== "claimed") throw new Error("expected claimed")
    ;(store as any).db
      .prepare(
        "UPDATE memory_jobs SET worker_id=?, lease_until=? WHERE kind='memory_consolidate_global' AND job_key='global'",
      )
      .run("pid:2147483000:dead", Math.floor(Date.now() / 1000))
    expect(store.releaseOrphanedPhase2Job()).toBe(true)
  })

  it("leaves untagged legacy running rows alone", () => {
    const { MemoryStore } = require("../src/store.js")
    const store = new MemoryStore()
    const claim = store.claimGlobalPhase2Job()
    if (claim.type !== "claimed") throw new Error("expected claimed")
    ;(store as any).db
      .prepare("UPDATE memory_jobs SET worker_id=? WHERE kind='memory_consolidate_global' AND job_key='global'")
      .run("legacy-uuid")
    expect(store.releaseOrphanedPhase2Job()).toBe(false)
  })

  it("respects cooldown after success", () => {
    const { MemoryStore } = require("../src/store.js")
    const store = new MemoryStore()
    const claim = store.claimGlobalPhase2Job()
    if (claim.type !== "claimed") throw new Error("expected claimed")
    store.markPhase2Succeeded(claim.ownershipToken)
    const again = store.claimGlobalPhase2Job()
    expect(again.type).toBe("skipped_cooldown")
  })

  it("reports only a clean current success and accepts a zero success watermark", () => {
    const { MemoryStore } = require("../src/store.js")
    const { openDb } = require("../src/db.js")
    const store = new MemoryStore()
    const first = store.claimGlobalPhase2Job()
    if (first.type !== "claimed") throw new Error("expected claimed")
    store.markPhase2Succeeded(first.ownershipToken, [])
    const success = store.phase2LastSuccess()
    expect(success?.last_success_watermark).toBe(0)
    expect(success?.finished_at).toBeGreaterThan(0)

    // A later failure overwrites finished_at. Do not misreport that failure
    // time as a successful run; Codex keeps one attempt timestamp as well.
    openDb().prepare("UPDATE memory_jobs SET finished_at=1 WHERE kind='memory_consolidate_global'").run()
    const retry = store.claimGlobalPhase2Job()
    if (retry.type !== "claimed") throw new Error("expected retry claim")
    store.markPhase2Failed(retry.ownershipToken, "later failure")
    expect(store.phase2LastSuccess()).toBeNull()
  })

  it("does not treat an initialized pending zero watermark as success", () => {
    const { MemoryStore } = require("../src/store.js")
    const store = new MemoryStore()
    const stage1Token = claimOne(store, "s1")
    store.markStage1Succeeded("s1", stage1Token, {
      session_id: "s1",
      source_updated_at: 1,
      raw_memory: "raw",
      rollout_summary: "summary",
      rollout_slug: null,
      generated_at: 1,
    })
    expect(store.phase2LastSuccess()).toBeNull()
  })

  it("keeps reporting a clean success after new input queues another run", () => {
    const { MemoryStore } = require("../src/store.js")
    const store = new MemoryStore()
    const phase2 = store.claimGlobalPhase2Job()
    if (phase2.type !== "claimed") throw new Error("expected phase2 claim")
    store.markPhase2Succeeded(phase2.ownershipToken, [])
    const success = store.phase2LastSuccess()

    const stage1Token = claimOne(store, "s1")
    store.markStage1Succeeded("s1", stage1Token, {
      session_id: "s1",
      source_updated_at: 1,
      raw_memory: "raw",
      rollout_summary: "summary",
      rollout_slug: null,
      generated_at: 1,
    })
    expect(store.phase2LastSuccess()).toEqual(success)
  })

  it("releasePhase2OnShutdown leaves the job immediately reclaimable", () => {
    const { MemoryStore } = require("../src/store.js")
    const { openDb } = require("../src/db.js")
    const store = new MemoryStore()
    const claim = store.claimGlobalPhase2Job()
    if (claim.type !== "claimed") throw new Error("expected claimed")
    store.releasePhase2OnShutdown(claim.ownershipToken)
    const job = openDb()
      .prepare(
        "SELECT status, lease_until, retry_at, last_error FROM memory_jobs WHERE kind='memory_consolidate_global'",
      )
      .get() as { status: string; lease_until: number | null; retry_at: number | null; last_error: string }
    expect(job.status).toBe("pending")
    expect(job.lease_until).toBeNull()
    expect(job.retry_at).toBeNull()
    expect(job.last_error).toContain("shutting down")
    const again = store.claimGlobalPhase2Job()
    expect(again.type).toBe("claimed")
  })

  it("failure enters retry backoff but never exhausts (codex phase-2 semantics)", () => {
    const { MemoryStore } = require("../src/store.js")
    const { openDb } = require("../src/db.js")
    const store = new MemoryStore()
    // Fail more times than retry_remaining would allow: with backoff elapsed,
    // the job must always be claimable again — codex never exhausts phase 2.
    for (let i = 0; i < 5; i++) {
      const claim = store.claimGlobalPhase2Job()
      expect(claim.type).toBe("claimed")
      if (claim.type !== "claimed") throw new Error("expected claimed")
      store.markPhase2Failed(claim.ownershipToken, `boom ${i}`)
      // Fresh failure: retry backoff blocks an immediate reclaim.
      expect(store.claimGlobalPhase2Job().type).toBe("skipped_retry_unavailable")
      openDb().prepare("UPDATE memory_jobs SET retry_at = 1 WHERE kind='memory_consolidate_global'").run()
    }
  })

  it("a failed run does not trigger the success cooldown", () => {
    const { MemoryStore } = require("../src/store.js")
    const { openDb } = require("../src/db.js")
    const store = new MemoryStore()
    const claim = store.claimGlobalPhase2Job()
    if (claim.type !== "claimed") throw new Error("expected claimed")
    store.markPhase2Failed(claim.ownershipToken, "boom")
    openDb().prepare("UPDATE memory_jobs SET retry_at = NULL WHERE kind='memory_consolidate_global'").run()
    // Backoff cleared: claimable immediately, no 6h cooldown for failures.
    expect(store.claimGlobalPhase2Job().type).toBe("claimed")
  })

  it("manual consolidation retry claims failures only and preserves active leases and quota backoff", () => {
    const { MemoryStore } = require("../src/store.js")
    const store = new MemoryStore()
    const options = { retryFailed: true }
    expect(store.claimGlobalPhase2Job(options)).toEqual({ type: "skipped_no_failure" })
    expect(store.phase2JobSnapshot()).toBeNull()
    const initial = store.claimGlobalPhase2Job()
    if (initial.type !== "claimed") throw new Error("expected initial claim")
    expect(store.claimGlobalPhase2Job(options)).toEqual({ type: "skipped_running" })
    store.markPhase2Failed(initial.ownershipToken, "Model unavailable")
    expect(store.claimGlobalPhase2Job()).toEqual({ type: "skipped_retry_unavailable" })
    const retry = store.claimGlobalPhase2Job(options)
    if (retry.type !== "claimed") throw new Error("expected retry claim")
    store.markPhase2Failed(retry.ownershipToken, "429 Too many requests")
    expect(store.claimGlobalPhase2Job(options)).toEqual({ type: "skipped_retry_unavailable" })
  })

  it("finalizes a failed global job even when the rejection was not an Error", () => {
    const { MemoryStore } = require("../src/store.js")
    const { openDb } = require("../src/db.js")
    const store = new MemoryStore()
    const claim = store.claimGlobalPhase2Job()
    if (claim.type !== "claimed") throw new Error("expected claimed")
    const malformed: any = new Error("ignored")
    malformed.message = Object.create(null)
    store.markPhase2Failed(claim.ownershipToken, malformed)
    const job = openDb()
      .prepare("SELECT status, lease_until, last_error FROM memory_jobs WHERE kind='memory_consolidate_global'")
      .get() as { status: string; lease_until: number | null; last_error: string }
    expect(job.status).toBe("failed")
    expect(job.lease_until).toBeNull()
    expect(job.last_error).toBe("unknown error")
  })

  it("failure fallback recovers a stuck unowned running row (codex failed_if_unowned)", () => {
    const { MemoryStore } = require("../src/store.js")
    const { openDb } = require("../src/db.js")
    const store = new MemoryStore()
    const claim = store.claimGlobalPhase2Job()
    if (claim.type !== "claimed") throw new Error("expected claimed")
    openDb().prepare("UPDATE memory_jobs SET ownership_token = NULL WHERE kind='memory_consolidate_global'").run()
    store.markPhase2Failed("stale-token", "boom")
    const row = openDb().prepare("SELECT status FROM memory_jobs WHERE kind='memory_consolidate_global'").get() as {
      status: string
    }
    expect(row.status).toBe("failed")
  })

  it("failure fallback does not touch a row owned by another worker", () => {
    const { MemoryStore } = require("../src/store.js")
    const { openDb } = require("../src/db.js")
    const store = new MemoryStore()
    const claim = store.claimGlobalPhase2Job()
    if (claim.type !== "claimed") throw new Error("expected claimed")
    store.markPhase2Failed("stale-token", "boom")
    const row = openDb().prepare("SELECT status FROM memory_jobs WHERE kind='memory_consolidate_global'").get() as {
      status: string
    }
    expect(row.status).toBe("running")
  })

  it("heartbeat refreshes lease and rejects non-owners", () => {
    const { MemoryStore } = require("../src/store.js")
    const store = new MemoryStore()
    const claim = store.claimGlobalPhase2Job()
    if (claim.type !== "claimed") throw new Error("expected claimed")
    expect(store.heartbeatPhase2Job(claim.ownershipToken)).toBe(true)
    expect(store.heartbeatPhase2Job("wrong-token")).toBe(false)
  })

  it("stale phase-2 owner cannot mark success after losing the lease", () => {
    const { MemoryStore } = require("../src/store.js")
    const { openDb } = require("../src/db.js")
    const store = new MemoryStore()
    const stale = store.claimGlobalPhase2Job()
    if (stale.type !== "claimed") throw new Error("expected claimed")
    openDb().prepare("UPDATE memory_jobs SET lease_until = 1 WHERE kind='memory_consolidate_global'").run()
    const fresh = store.claimGlobalPhase2Job()
    expect(fresh.type).toBe("claimed")
    store.markPhase2Succeeded(stale.ownershipToken)
    const job = openDb().prepare("SELECT status FROM memory_jobs WHERE kind='memory_consolidate_global'").get() as {
      status: string
    }
    expect(job.status).toBe("running")
  })
})

describe("MemoryStore phase2 input selection", () => {
  const DAY = 24 * 60 * 60 * 1000

  function seed(store: any, id: string, sourceUpdatedAt: number) {
    const claims = store.claimStage1Jobs([{ id, updated_at: sourceUpdatedAt }])
    store.markStage1Succeeded(id, claims[0].ownershipToken, {
      session_id: id,
      source_updated_at: sourceUpdatedAt,
      raw_memory: "r",
      rollout_summary: "s",
      rollout_slug: null,
      generated_at: sourceUpdatedAt,
    })
  }

  it("keeps old memories that are still in use and drops old unused ones", () => {
    const { MemoryStore } = require("../src/store.js")
    const { openDb } = require("../src/db.js")
    const store = new MemoryStore()
    const now = Date.now()
    seed(store, "fresh", now - 1 * DAY)
    seed(store, "old-used", now - 60 * DAY)
    seed(store, "old-unused", now - 60 * DAY)
    openDb()
      .prepare("UPDATE memory_stage1_outputs SET last_usage = ? WHERE session_id = 'old-used'")
      .run(now - 1 * DAY)
    const selected = store.getPhase2InputSelection(50, 30).map((o: any) => o.session_id)
    expect(selected).toContain("fresh")
    expect(selected).toContain("old-used")
    expect(selected).not.toContain("old-unused")
  })

  it("excludes disabled and polluted sessions so their files get forgotten", () => {
    const { MemoryStore } = require("../src/store.js")
    const store = new MemoryStore()
    const now = Date.now()
    seed(store, "ok", now - 1 * DAY)
    seed(store, "bad", now - 1 * DAY)
    seed(store, "off", now - 1 * DAY)
    store.markPolluted("bad")
    store.setMemoryMode("off", "disabled")
    const selected = store.getPhase2InputSelection(50, 30).map((o: any) => o.session_id)
    expect(selected).toEqual(["ok"])
  })

  it("markPhase2Succeeded records the consumed snapshots and pruning spares them", () => {
    const { MemoryStore } = require("../src/store.js")
    const { openDb } = require("../src/db.js")
    const store = new MemoryStore()
    const now = Date.now()
    const old = now - 60 * DAY
    seed(store, "kept", old)
    seed(store, "dropped", old)
    const claim = store.claimGlobalPhase2Job()
    if (claim.type !== "claimed") throw new Error("expected claimed")
    store.markPhase2Succeeded(claim.ownershipToken, [{ session_id: "kept", source_updated_at: old }])
    // Completion watermark = max consumed source_updated_at (codex semantics).
    const job = openDb()
      .prepare("SELECT last_success_watermark FROM memory_jobs WHERE kind='memory_consolidate_global'")
      .get() as { last_success_watermark: number }
    expect(job.last_success_watermark).toBe(old)
    expect(store.pruneStage1Outputs(30)).toBe(1)
    expect(store.stage1Outputs().map((o: any) => o.session_id)).toEqual(["kept"])
  })

  it("markPhase2Succeeded without ownership leaves the selected-input flags untouched", () => {
    const { MemoryStore } = require("../src/store.js")
    const { openDb } = require("../src/db.js")
    const store = new MemoryStore()
    const old = Date.now() - DAY
    seed(store, "kept", old)
    const claim = store.claimGlobalPhase2Job()
    if (claim.type !== "claimed") throw new Error("expected claimed")
    store.markPhase2Succeeded(claim.ownershipToken, [{ session_id: "kept", source_updated_at: old }])
    // A worker that lost ownership must not clear the flags of the run that
    // superseded it (job update and flag rewrite are one transaction).
    store.markPhase2Succeeded("stale-token", [])
    const row = openDb()
      .prepare("SELECT selected_for_phase2 FROM memory_stage1_outputs WHERE session_id='kept'")
      .get() as { selected_for_phase2: number }
    expect(row.selected_for_phase2).toBe(1)
  })

  it("deleting a selected output enqueues phase 2 to forget it", () => {
    const { MemoryStore } = require("../src/store.js")
    const { openDb } = require("../src/db.js")
    const store = new MemoryStore()
    const sourceUpdatedAt = Date.now() - DAY
    seed(store, "selected", sourceUpdatedAt)
    const claim = store.claimGlobalPhase2Job()
    if (claim.type !== "claimed") throw new Error("expected claimed")
    store.markPhase2Succeeded(claim.ownershipToken, [{ session_id: "selected", source_updated_at: sourceUpdatedAt }])

    expect(store.deleteSessionMemory("selected")).toBe(true)
    expect(store.stage1Outputs()).toEqual([])
    const phase2 = openDb()
      .prepare("SELECT status, input_watermark FROM memory_jobs WHERE kind='memory_consolidate_global'")
      .get() as { status: string; input_watermark: number }
    expect(phase2.status).toBe("pending")
    expect(phase2.input_watermark).toBeGreaterThan(sourceUpdatedAt)
    expect(
      openDb().prepare("SELECT 1 FROM memory_jobs WHERE kind='memory_stage1' AND job_key='selected'").get(),
    ).toBeNull()
  })

  it("deleting an unselected output does not enqueue forgetting", () => {
    const { MemoryStore } = require("../src/store.js")
    const { openDb } = require("../src/db.js")
    const store = new MemoryStore()
    const sourceUpdatedAt = Date.now() - DAY
    seed(store, "unselected", sourceUpdatedAt)
    const claim = store.claimGlobalPhase2Job()
    if (claim.type !== "claimed") throw new Error("expected claimed")
    store.markPhase2Succeeded(claim.ownershipToken, [])

    expect(store.deleteSessionMemory("unselected")).toBe(false)
    const phase2 = openDb()
      .prepare("SELECT status, input_watermark FROM memory_jobs WHERE kind='memory_consolidate_global'")
      .get() as { status: string; input_watermark: number }
    expect(phase2).toEqual({ status: "done", input_watermark: sourceUpdatedAt })
  })

  it("pruneStage1Outputs deletes only old unused rows", () => {
    const { MemoryStore } = require("../src/store.js")
    const { openDb } = require("../src/db.js")
    const store = new MemoryStore()
    const now = Date.now()
    seed(store, "fresh", now - 1 * DAY)
    seed(store, "old-used", now - 60 * DAY)
    seed(store, "old-unused", now - 60 * DAY)
    openDb()
      .prepare("UPDATE memory_stage1_outputs SET last_usage = ? WHERE session_id = 'old-used'")
      .run(now - 1 * DAY)
    const deleted = store.pruneStage1Outputs(30)
    expect(deleted).toBe(1)
    const remaining = store.stage1Outputs().map((o: any) => o.session_id)
    expect(remaining.sort()).toEqual(["fresh", "old-used"])
  })
})

describe("MemoryStore session meta", () => {
  it("sets and reads memory mode", () => {
    const { MemoryStore } = require("../src/store.js")
    const store = new MemoryStore()
    expect(store.getMemoryMode("s1")).toBeNull()
    store.setMemoryMode("s1", "disabled")
    expect(store.getMemoryMode("s1")).toBe("disabled")
    store.markPolluted("s1")
    expect(store.isPolluted("s1")).toBe(true)
    expect(store.getMemoryMode("s1")).toBe("polluted")
  })

  it("stampMemoryModeIfAbsent never overrides an existing mode", () => {
    const { MemoryStore } = require("../src/store.js")
    const store = new MemoryStore()
    store.stampMemoryModeIfAbsent("s1", "disabled")
    expect(store.getMemoryMode("s1")).toBe("disabled")
    store.stampMemoryModeIfAbsent("s1", "enabled")
    expect(store.getMemoryMode("s1")).toBe("disabled")
    store.markPolluted("s2")
    store.stampMemoryModeIfAbsent("s2", "disabled")
    expect(store.getMemoryMode("s2")).toBe("polluted")
  })

  it("clearMemoryData wipes outputs and jobs but preserves session modes", () => {
    const { MemoryStore } = require("../src/store.js")
    const { openDb } = require("../src/db.js")
    const store = new MemoryStore()
    const claims = store.claimStage1Jobs(sessions("s1"))
    store.markStage1Succeeded("s1", claims[0].ownershipToken, {
      session_id: "s1",
      source_updated_at: 1,
      raw_memory: "r",
      rollout_summary: "s",
      rollout_slug: null,
      generated_at: 1,
    })
    store.setMemoryMode("s2", "disabled")
    store.recordUsageOnce("main", "assistant-reset", ["s1"])
    store.clearMemoryData()
    expect(store.stage1Outputs().length).toBe(0)
    // codex clear_memory_data preserves memory modes: disabled stays disabled.
    expect(store.getMemoryMode("s2")).toBe("disabled")
    // Stage-1 job rows are gone; only the post-wipe phase-2 cooldown marker remains.
    const stage1Left = openDb().prepare("SELECT COUNT(*) AS c FROM memory_jobs WHERE kind='memory_stage1'").get() as {
      c: number
    }
    expect(stage1Left.c).toBe(0)
    const ledgerLeft = openDb().prepare("SELECT COUNT(*) AS c FROM memory_citation_usage").get() as { c: number }
    expect(ledgerLeft.c).toBe(0)
    store.upsertStage1Output({
      session_id: "s1",
      source_updated_at: 2,
      raw_memory: "m2",
      rollout_summary: "s2",
      rollout_slug: null,
      generated_at: 2,
    })
    expect(store.recordUsageOnce("main", "assistant-reset", ["s1"])).toEqual(["s1"])
    // Without this marker, idle hooks first-run-claim phase 2 and ensureLayout
    // re-seeds the wiped memory root (live e2e reset race).
    expect(store.claimGlobalPhase2Job().type).toBe("skipped_cooldown")
    const marker = openDb()
      .prepare("SELECT status, last_error, finished_at FROM memory_jobs WHERE kind='memory_consolidate_global'")
      .get() as { status: string; last_error: string | null; finished_at: number }
    expect(marker.status).toBe("done")
    expect(marker.last_error).toBeNull()
    expect(marker.finished_at).toBeGreaterThan(0)
    // Enqueue after a later stage-1 must not bypass the cooldown window.
    const again = store.claimStage1Jobs(sessions("s3"))
    store.markStage1Succeeded("s3", again[0].ownershipToken, {
      session_id: "s3",
      source_updated_at: Date.now(),
      raw_memory: "r",
      rollout_summary: "s",
      rollout_slug: null,
      generated_at: Date.now(),
    })
    expect(store.claimGlobalPhase2Job().type).toBe("skipped_cooldown")
  })
})

describe("versioned job DB", () => {
  it("isolates v2 jobs while sharing session_meta on memory.db", () => {
    const { MemoryStore } = require("../src/store.js")
    const { closeDb, openDb } = require("../src/db.js")
    const { applyPluginOptions } = require("../src/options-runtime.js")
    const { memoryDbPath, sessionMetaDbPath } = require("../src/paths.js")

    const v1 = new MemoryStore()
    v1.setMemoryMode("ses_shared", "disabled")
    const v1Claim = v1.claimStage1Jobs([{ id: "ses_v1", updated_at: 1000 }])
    expect(v1Claim).toHaveLength(1)
    const v1JobsPath = memoryDbPath()
    expect(v1JobsPath).toBe(sessionMetaDbPath())

    applyPluginOptions({ version: "v2" })
    closeDb()
    const v2 = new MemoryStore()
    expect(v2.getMemoryMode("ses_shared")).toBe("disabled")
    expect(v2.stage1Outputs()).toEqual([])
    const v2Claim = v2.claimStage1Jobs([{ id: "ses_v2", updated_at: 1000 }])
    expect(v2Claim).toHaveLength(1)
    expect(memoryDbPath()).toBe(path.join(TEST_ROOT, "memory_v2.db"))
    expect(fs.existsSync(path.join(TEST_ROOT, "memory_v2.db"))).toBe(true)
    expect(fs.existsSync(path.join(TEST_ROOT, "memories"))).toBe(false)
    expect(openDb().prepare("SELECT job_key FROM memory_jobs WHERE kind='memory_stage1'").all()).toEqual([
      { job_key: "ses_v2" },
    ])

    applyPluginOptions({ version: "v1" })
    closeDb()
    const v1b = new MemoryStore()
    expect(v1b.getMemoryMode("ses_shared")).toBe("disabled")
    expect(openDb().prepare("SELECT job_key FROM memory_jobs WHERE kind='memory_stage1'").all()).toEqual([
      { job_key: "ses_v1" },
    ])
  })
})
