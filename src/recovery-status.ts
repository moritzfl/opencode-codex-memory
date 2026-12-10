import { pluginOptions } from "./options.js"
import { providerCapacityBlockedUntil, isProviderCapacityError } from "./ratelimit.js"
import { redact } from "./redact.js"
import type { MemoryNotice, MemoryRetryPhase } from "./recovery-info.js"
import { SHUTDOWN_JOB_ERROR, type MemoryStore } from "./store.js"

type JobSnapshot = {
  version: MemoryStore["version"]
  phase1: ReturnType<MemoryStore["stage1JobSnapshot"]>
  phase2: ReturnType<MemoryStore["phase2JobSnapshot"]>
}

/** Recovery advice is based on active writers, regardless of the current session's read version. */
export function recoveryNotices(writers: JobSnapshot[], now: number): MemoryNotice[] {
  if (!pluginOptions.generate_memories) return []
  const providerBlocks = {
    extraction: providerCapacityBlockedUntil("phase1", pluginOptions.extract_model, now),
    consolidation: providerCapacityBlockedUntil("phase2", pluginOptions.consolidation_model, now),
  } as const
  const notices: MemoryNotice[] = []
  const add = (entry: MemoryNotice) =>
    notices.push(entry.detail ? { ...entry, detail: redact(entry.detail).slice(0, 400) } : entry)
  const retryAt = (unixSeconds?: number | null) =>
    unixSeconds != null && unixSeconds * 1000 > now ? unixSeconds * 1000 : undefined

  const failure = (
    phase: MemoryRetryPhase,
    version: JobSnapshot["version"],
    error: string | undefined,
    time: number | undefined,
    failedAt?: number | null,
  ) => {
    const capacity = isProviderCapacityError(error)
    const blockedUntil = providerBlocks[phase]
    add({
      kind: capacity ? "provider_capacity" : phase === "extraction" ? "extraction_retry" : "consolidation_failed",
      phase,
      version,
      ...(error ? { detail: error } : {}),
      ...(time !== undefined ? { retryAt: time } : {}),
      ...(failedAt != null ? { failedAt: failedAt * 1000 } : {}),
      ...(capacity && blockedUntil !== undefined ? { providerBlockedUntil: blockedUntil } : {}),
      ...(!blockedUntil && (!capacity || phase === "extraction" || time === undefined) ? { retryPhase: phase } : {}),
    })
  }

  for (const { version, phase1, phase2 } of writers) {
    if (phase2?.last_error && phase2.last_error !== SHUTDOWN_JOB_ERROR)
      failure("consolidation", version, phase2.last_error, retryAt(phase2.retry_at), phase2.finished_at)

    const exhausted = phase1.latest_exhausted
    if (exhausted)
      add({
        kind: "extraction_exhausted",
        phase: "extraction",
        version,
        detail: exhausted.last_error,
        sessionID: exhausted.session_id,
        ...(exhausted.finished_at != null ? { failedAt: exhausted.finished_at * 1000 } : {}),
        ...(!providerBlocks.extraction ? { retryPhase: "extraction" } : {}),
      })

    const { backoff, due } = phase1.by_failure_class
    if (backoff || due) {
      const error = phase1.recent_errors.find((entry) => entry.failure_class === (due ? "due" : "backoff"))
      failure(
        "extraction",
        version,
        error?.last_error,
        due ? undefined : retryAt(phase1.next_retry_at),
        error?.finished_at,
      )
    }
    const capacity = phase1.latest_capacity
    if (capacity) failure("extraction", version, capacity.last_error, retryAt(capacity.retry_at), capacity.finished_at)
  }
  for (const phase of ["extraction", "consolidation"] as const) {
    const until = providerBlocks[phase]
    if (
      until !== undefined &&
      !notices.some((entry) => entry.phase === phase && entry.providerBlockedUntil !== undefined)
    )
      add({ kind: "provider_capacity", phase, providerBlockedUntil: until })
  }
  return notices
}
