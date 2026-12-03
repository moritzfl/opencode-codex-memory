import { isMemoryWorkInFlight, retryFailedExtractions, runMemoryConsolidation } from "./pipeline.js"
import { isPluginShuttingDown } from "./lifecycle.js"
import { pluginOptions } from "./options.js"
import { recordDiagnostic } from "./diagnostics.js"
import type { MemoryRetry, MemoryRetryPhase } from "./recovery-info.js"
import { existingMemoryStores } from "./store.js"

type Outcome = Omit<MemoryRetry, "phase">

const capacity: Outcome = {
  state: "blocked",
  message:
    "A background model is still rate-limited. Wait for the limit to clear. Backup models can help on future runs.",
}
const running: Outcome = {
  state: "blocked",
  message: "Memory work is already running. Try again when it finishes.",
}

async function retryExtraction(excludeSession?: string): Promise<Outcome> {
  const passes = await retryFailedExtractions(excludeSession)
  const completed = passes.filter((pass) => pass.status === "completed")
  const saved = completed.reduce((total, pass) => total + pass.saved, 0)
  const noOutput = completed.reduce((total, pass) => total + pass.noOutput, 0)
  const failed = completed.reduce((total, pass) => total + pass.failed, 0)
  const interrupted =
    completed.some((pass) => pass.skipped > 0) || passes.some((pass) => pass.status === "shutting_down")
  const passFailed = passes.some((pass) => pass.status === "failed")
  const savedMessage = saved ? `Saved ${saved} ${saved === 1 ? "recap" : "recaps"} for consolidation. ` : ""
  if (failed || passFailed) {
    return {
      state: "failed",
      message: `${savedMessage}Some attempts still failed. Check the latest diagnostics in the panel or memory_inspect.`,
    }
  }
  if (passes.some((pass) => pass.status === "discovery_failed"))
    return {
      state: "blocked",
      message: savedMessage + "Couldn’t list conversations. Check the OpenCode service, then retry.",
    }
  if (passes.some((pass) => pass.status === "provider_capacity"))
    return { state: "blocked", message: savedMessage + capacity.message }
  if (passes.some((pass) => pass.status === "already_running"))
    return { state: "blocked", message: savedMessage + running.message }
  if (interrupted)
    return { state: "blocked", message: savedMessage + "The retry was interrupted. Try again when OpenCode is ready." }
  if (saved || noOutput) {
    return {
      state: "completed",
      conversationsProcessed: new Set(completed.flatMap((pass) => pass.retried)).size,
      message: saved
        ? `${savedMessage}Memory will update on the next eligible consolidation.`
        : "Extraction finished. There was no new memory to save.",
    }
  }
  return {
    state: "blocked",
    message: "No failed sessions were eligible. Check learning preferences, idle and age limits, and provider backoff.",
  }
}

async function retryConsolidation(): Promise<Outcome> {
  const results = await runMemoryConsolidation(true)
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
): { ok: false; message: string } | { ok: true; completion: Promise<MemoryRetry> } {
  const message = memoryRetryBlockedReason()
  if (message) return { ok: false, message }

  latestRetry = {
    phase,
    state: "running",
    message:
      phase === "extraction"
        ? "Retrying a batch of failed sessions with the current background models."
        : "Retrying the failed memory update with the current background models.",
  }
  finishedAt = undefined
  const completion = (phase === "extraction" ? retryExtraction(excludeSession) : retryConsolidation())
    .catch((error): Outcome => {
      recordDiagnostic("error", "manual-retry", String(error))
      return { state: "failed", message: "The retry could not finish. Check memory_inspect for details." }
    })
    .then((outcome) => {
      const result = { phase, ...outcome }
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
