import { modelList, pluginOptions } from "./options.js"
import { memoryDbPath } from "./paths.js"

export interface RateLimitInfo {
  ok: boolean
  reason?: string
}

export type MemoryPhase = "phase1" | "phase2"

export interface ProviderCapacityBackoff {
  scope: string
  retry_at: number
}

export class ProviderCapacityError extends Error {
  constructor(
    message: string,
    readonly statusCode?: number,
  ) {
    super(message)
    this.name = "ProviderCapacityError"
  }
}

/**
 * Process-local anti-stampede for phase 1, plus an observed-quota circuit
 * breaker that stands in for Codex guard.rs.
 *
 * Codex has no wall-clock throttle: it reads live provider quota once per
 * startup (memories/write/src/guard.rs) and fails open when unknown. Opencode
 * does not expose provider rate limits to plugins, so this stub:
 * - keeps prompt/execution triggers from hammering discovery + claim (30s, phase 1)
 * - after a quota/rate-limit API error, skips further claims until the same
 *   1h window Codex uses for job retry_at — so a quota outage cannot burn
 *   every eligible session's retry budget
 *
 * Semantics deliberately match "do not start another token-using run too
 * often", not "do not look often":
 * - checkRateLimit only reads clocks (empty/no-claim passes do not stamp)
 * - markRateLimitUsed stamps after a stage-1 claim actually succeeds
 * - noteProviderCapacityExhausted stamps after an observed quota error
 * - phase 2 has no 30s timer; the DB claim + 6h cooldown serialize it.
 *   The observed-quota stamp still skips phase 2 (Codex start.rs skips both).
 */
const lastPhase1Work = new Map<string, number>()
const providerCapacityUntil = new Map<string, number>()

const MIN_PHASE1_INTERVAL_MS = 30_000
export const PROVIDER_CAPACITY_BACKOFF_MS = 3_600_000

const PROVIDER_CAPACITY_RE =
  /usage limit|free usage exceeded|provider capacity exhausted|rate[\s_-]?limit|quota\s+(?:exceeded|exhausted|reached)|exceeded (?:your|the) (?:[\w-]+ )?quota|too many requests|\b429\b|resource_exhausted|insufficient_quota|billing.?hard.?limit|(?:api|billing|spending) budget\s+(?:exhausted|exceeded)|payment required|"status(?:Code)?"\s*:\s*"?402\b/i
// A single request larger than the per-minute budget (OpenAI "Request too
// large … tokens per min", sent as 429) never succeeds on retry; treating it
// as capacity would keep that session pending forever and trip the breaker
// for every other extraction on each attempt.
const REQUEST_SIZE_RE = /request too large|context[\s_-]?length|maximum context|prompt is too long|too many tokens/i

function errorRecord(error: unknown): Record<string, unknown> | null {
  return error && typeof error === "object" ? (error as Record<string, unknown>) : null
}

function providerCapacityStatusCode(error: unknown): number | null {
  const record = errorRecord(error)
  const data = errorRecord(record?.data)
  const value = record?.statusCode ?? record?.status ?? data?.statusCode ?? data?.status
  if (typeof value === "number") return value
  if (typeof value === "string" && /^\d+$/.test(value)) return Number(value)
  return null
}

export function providerCapacityMessage(error: unknown): string {
  try {
    if (typeof error === "string") return error
    if (error instanceof Error) return String(error.message ?? "unknown error")
    const record = errorRecord(error)
    const data = errorRecord(record?.data)
    const message = record?.message ?? data?.message
    if (typeof message === "string") return message
    return String(error ?? "unknown error")
  } catch {
    return "unknown error"
  }
}

export function isProviderCapacityError(error: unknown): boolean {
  if (error instanceof ProviderCapacityError) return true
  const message = providerCapacityMessage(error)
  if (REQUEST_SIZE_RE.test(message)) return false
  const statusCode = providerCapacityStatusCode(error)
  if (statusCode === 429 || statusCode === 402) return true
  return PROVIDER_CAPACITY_RE.test(message)
}

// One scope per model in a fallback chain; an unset model shares the phase default.
function providerCapacityScopes(phase: MemoryPhase, model?: string): string[] {
  const models = modelList(model)
  return models.length > 0 ? models.map((m) => `model:${m}`) : [`phase:${phase}:default`]
}

export function activeProviderCapacityBackoffs(now = Date.now()): ProviderCapacityBackoff[] {
  const active: ProviderCapacityBackoff[] = []
  for (const [scope, until] of providerCapacityUntil) {
    if (until <= now) {
      providerCapacityUntil.delete(scope)
      continue
    }
    active.push({ scope, retry_at: Math.floor(until / 1000) })
  }
  return active.sort((a, b) => a.scope.localeCompare(b.scope))
}

/** True when every model in the (comma-separated) chain is in quota backoff. */
export function isProviderCapacityBlocked(phase: MemoryPhase, model?: string, now = Date.now()): boolean {
  return providerCapacityBlockedUntil(phase, model, now) !== undefined
}

/** When the first configured model can be tried again, if the whole chain is backed off. */
export function providerCapacityBlockedUntil(phase: MemoryPhase, model: string | undefined, now: number) {
  const until = Math.min(...providerCapacityScopes(phase, model).map((scope) => providerCapacityUntil.get(scope) ?? 0))
  return until > now ? until : undefined
}

/** Call after a quota/rate-limit failure so later passes skip claiming. */
export function noteProviderCapacityExhausted(phase: MemoryPhase, model?: string, now = Date.now()): void {
  for (const scope of providerCapacityScopes(phase, model)) {
    providerCapacityUntil.set(scope, now + PROVIDER_CAPACITY_BACKOFF_MS)
  }
}

export async function checkRateLimit(kind: MemoryPhase = "phase1", model?: string): Promise<RateLimitInfo> {
  if (isProviderCapacityBlocked(kind, model)) {
    return {
      ok: false,
      reason: `provider capacity exhausted for ${providerCapacityScopes(kind, model).join(", ")} (observed quota/rate-limit)`,
    }
  }
  // Phase 2: no 30s gate (codex relies on DB claim/cooldown only).
  if (kind === "phase2") return { ok: true }

  // Live harness sets options.test; skip the process stampede timer there.
  if (pluginOptions.test) return { ok: true }

  const now = Date.now()
  if (now - (lastPhase1Work.get(memoryDbPath()) ?? 0) < MIN_PHASE1_INTERVAL_MS) {
    return { ok: false, reason: "phase1 rate limit (30s since last claimed work)" }
  }
  return { ok: true }
}

/** Call after a phase-1 pass claimed at least one job (token-using work started). */
export function markRateLimitUsed(kind: "phase1" | "phase2" = "phase1"): void {
  if (kind === "phase1") lastPhase1Work.set(memoryDbPath(), Date.now())
}

/** Test seam: reset the process-local stamps. */
export function resetRateLimitForTest(): void {
  lastPhase1Work.clear()
  providerCapacityUntil.clear()
}
