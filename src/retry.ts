import { isMemoryWorkInFlight, retryFailedExtractions, runMemoryConsolidation } from "./pipeline.js"
import { isPluginShuttingDown } from "./lifecycle.js"
import { pluginOptions } from "./options.js"
import { recordDiagnostic } from "./diagnostics.js"
import type { MemoryRetry, MemoryRetryPhase, MemoryRetryRequest } from "./recovery-info.js"
import { existingMemoryStores } from "./store.js"
import type { Phase1Result } from "./phase1.js"
import { writeMemoryVersions } from "./memory-version.js"

type Outcome = Omit<MemoryRetry, "phase">
export type ExtractionRetry = (
  progress: (message: string) => void,
) => Promise<{ passes: Phase1Result[]; targetCount?: number }>

const capacity: Outcome = {
  state: "blocked",
  message:
    "A background model is still rate-limited. Wait for the limit to clear. Backup models can help on future runs.",
}
const running: Outcome = {
  state: "blocked",
  message: "Memory work is already running. Try again when it finishes.",
}

function retryExtraction(passes: Phase1Result[], planned: boolean, targetCount?: number): Outcome {
  const completed = passes.filter((pass) => pass.status === "completed")
  const saved = completed.reduce((total, pass) => total + pass.saved, 0)
  const noOutput = completed.reduce((total, pass) => total + pass.noOutput, 0)
  const failed = completed.reduce((total, pass) => total + pass.failed, 0)
  const interrupted =
    completed.some((pass) => pass.skipped > 0) || passes.some((pass) => pass.status === "shutting_down")
  const passFailed = passes.some((pass) => pass.status === "failed")
  const unsuccessful = new Set(completed.flatMap((pass) => pass.retryFailures))
  const processed = new Set(completed.flatMap((pass) => pass.retried).filter((id) => !unsuccessful.has(id))).size
  const skipped = (targetCount ?? 0) - processed - unsuccessful.size
  const counts = {
    ...(processed > 0 ? { conversationsProcessed: processed } : {}),
    ...(planned && unsuccessful.size > 0 ? { conversationsFailed: unsuccessful.size } : {}),
    ...(skipped > 0 ? { conversationsSkipped: skipped } : {}),
  }
  const savedMessage = saved ? `Saved ${saved} ${saved === 1 ? "recap" : "recaps"} for consolidation. ` : ""
  if (passes.some((pass) => pass.status === "generation_disabled"))
    return { ...counts, state: "blocked", message: savedMessage + "Stopped because learning was paused." }
  if (passes.some((pass) => pass.status === "provider_capacity"))
    return { ...counts, state: "blocked", message: savedMessage + capacity.message }
  if (failed || passFailed) {
    return {
      state: "failed",
      ...counts,
      message: `${savedMessage}${counts.conversationsFailed ? "" : "Some attempts still failed. "}See the latest diagnostics in the panel or memory_inspect.`,
    }
  }
  if (passes.some((pass) => pass.status === "discovery_failed"))
    return {
      state: "blocked",
      ...counts,
      message: savedMessage + "Couldn’t list conversations. Check the OpenCode service, then retry.",
    }
  if (passes.some((pass) => pass.status === "already_running"))
    return { ...counts, state: "blocked", message: savedMessage + running.message }
  if (interrupted)
    return {
      ...counts,
      state: "blocked",
      message: savedMessage + "The retry was interrupted. Try again when OpenCode is ready.",
    }
  if (saved || noOutput) {
    return {
      state: "completed",
      ...counts,
      message: saved
        ? `${savedMessage}Memory will update on the next eligible consolidation.`
        : "Extraction finished. There was no new memory to save.",
    }
  }
  return {
    ...counts,
    state: "blocked",
    message: planned
      ? "No failed conversations are ready to retry."
      : "No failed sessions were eligible. Check learning preferences, idle and age limits, and provider backoff.",
  }
}

async function retryConsolidation(canStart?: () => boolean): Promise<Outcome> {
  const results = await runMemoryConsolidation(true, canStart)
  const succeeded = results.some((status) => status === "succeeded" || status === "no_workspace_changes")
  const remains = results.filter(
    (status) => !["succeeded", "no_workspace_changes", "skipped_no_failure"].includes(status),
  )
  if (!remains.length)
    return {
      state: succeeded ? "completed" : "blocked",
      message: succeeded
        ? "Consolidation finished. Memory is ready to use."
        : "No failed consolidation is left to retry.",
    }
  const prefix = succeeded ? "Consolidation finished for one memory version. " : ""
  if (remains.every((status) => status === "skipped_rate_limit" || status === "skipped_retry_unavailable"))
    return { state: "blocked", message: prefix + capacity.message }
  if (remains.every((status) => status === "already_running" || status === "skipped_running"))
    return { state: "blocked", message: prefix + running.message }
  if (remains.every((status) => status === "shutting_down"))
    return { state: "blocked", message: prefix + "The retry was interrupted. Try again when OpenCode is ready." }
  if (remains.every((status) => status === "generation_disabled"))
    return { state: "blocked", message: prefix + "Turn on Learn from sessions first." }
  return {
    state: "failed",
    message: prefix + "Consolidation still failed. Check the latest error before retrying again.",
  }
}

async function updateMemory(run: () => Promise<string[]>): Promise<Outcome> {
  const outcomes = await run()
  const updated = outcomes.includes("succeeded")
  const skipped = outcomes.filter((result) => result !== "succeeded" && result !== "no_workspace_changes")
  if (!skipped.length)
    return { state: "completed", message: updated ? "Memory updated." : "No changes to consolidate." }
  const prefix = updated ? "One memory version was updated. " : ""
  if (skipped.every((result) => result === "generation_disabled"))
    return { state: "blocked", message: prefix + "Stopped because learning was paused." }
  if (skipped.every((result) => result === "skipped_retry_unavailable")) {
    const writers = writeMemoryVersions()
    const times = existingMemoryStores().flatMap((store) => {
      if (outcomes[writers.indexOf(store.version)] !== "skipped_retry_unavailable") return []
      const retryAt = store.phase2JobSnapshot()?.retry_at
      return retryAt == null ? [] : [retryAt * 1000]
    })
    const until = times.length ? ` until ${new Date(Math.min(...times)).toLocaleString()}` : ""
    return {
      state: "blocked",
      message: prefix + `An earlier update is waiting to retry${until}. Use Retry consolidation to try now if offered.`,
    }
  }
  if (skipped.every((result) => result === "skipped_rate_limit"))
    return { state: "blocked", message: prefix + "Consolidation is waiting for the provider rate limit to clear." }
  if (skipped.every((result) => result === "skipped_running" || result === "already_running"))
    return { state: "blocked", message: prefix + running.message }
  if (skipped.every((result) => result === "shutting_down"))
    return { state: "blocked", message: prefix + "The update was interrupted because OpenCode is stopping." }
  return {
    state: "failed",
    message: prefix + "Memory did not finish updating. See the consolidation status for details.",
  }
}

const listeners = new Set<() => void>()
let activeRetry: Promise<MemoryRetry> | undefined
let latestRetry: MemoryRetry | null = null
let finishedAt: number | undefined

export function memoryRetryStatus(maxAgeMs = Infinity): MemoryRetry | null {
  if (!latestRetry) return null
  const completedExtraction = latestRetry.phase === "extraction" && latestRetry.state === "completed"
  if (!completedExtraction && finishedAt !== undefined && Date.now() - finishedAt >= maxAgeMs) return null
  return { ...latestRetry }
}

export function memoryRetryBlockedReason(): string | undefined {
  if (isPluginShuttingDown()) return "Memory is stopping. Try again when OpenCode is ready."
  if (!pluginOptions.generate_memories) return "Turn on Learn from sessions first."
  if (activeRetry || isMemoryWorkInFlight() || existingMemoryStores().some((store) => store.hasActiveJobLease()))
    return running.message
}

export function onMemoryRetryChanged(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

function notify(): void {
  for (const listener of listeners) {
    try {
      listener()
    } catch (error) {
      recordDiagnostic("warn", "manual-retry", `Status notification failed: ${String(error)}`)
    }
  }
}

export function clearMemoryRetryResult(): void {
  if (activeRetry) return
  latestRetry = null
  finishedAt = undefined
}

export async function waitForMemoryRetry(): Promise<void> {
  await activeRetry
}

/** Same process-wide retry for panel actions and tools. Callers may await the outcome or read status. */
export function requestMemoryRetry(
  phase: MemoryRetryPhase,
  excludeSession?: string,
  options?: { extraction?: ExtractionRetry; canStart?: () => boolean; all?: boolean },
): MemoryRetryRequest {
  const message =
    phase === "consolidation"
      ? "Retrying the failed memory update with the current background models."
      : options?.all
        ? "Checking all failed conversations for retry eligibility."
        : "Retrying a batch of failed sessions with the current background models."
  return requestMemoryWork(phase, message, async (progress) => {
    if (phase === "consolidation") return retryConsolidation(options?.canStart)
    if (!options?.extraction) return retryExtraction(await retryFailedExtractions(excludeSession), false)
    const { passes, targetCount } = await options.extraction(progress)
    return retryExtraction(passes, true, targetCount)
  })
}

export function requestMemoryUpdate(run: () => Promise<string[]>): MemoryRetryRequest {
  return requestMemoryWork(
    "consolidation",
    "Processing eligible conversations and consolidating memory.",
    () => updateMemory(run),
    "update",
  )
}

function requestMemoryWork(
  phase: MemoryRetryPhase,
  initialMessage: string,
  run: (progress: (message: string) => void) => Promise<Outcome>,
  action?: "update",
): MemoryRetryRequest {
  const message = memoryRetryBlockedReason()
  if (message) return { ok: false, message }

  const operation = {
    ...(action ? { action } : {}),
    phase,
  }
  latestRetry = { ...operation, state: "running", message: initialMessage }
  finishedAt = undefined
  const completion = run((message) => {
    latestRetry = { ...operation, state: "running", message }
    notify()
  })
    .catch((error): Outcome => {
      recordDiagnostic("error", "manual-retry", String(error))
      return {
        state: "failed",
        message: `The ${action ?? "retry"} could not finish. Check memory_inspect for details.`,
      }
    })
    .then((outcome) => {
      const result = { ...operation, ...outcome }
      latestRetry = result
      finishedAt = Date.now()
      activeRetry = undefined
      notify()
      return result
    })
  activeRetry = completion
  notify()
  return { ok: true, completion }
}
