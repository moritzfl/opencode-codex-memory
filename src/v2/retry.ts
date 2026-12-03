import { retryFailedExtractions, runMemoryConsolidation } from "../pipeline.js"
import type { MemoryRetry, MemoryRetryPhase } from "./status-rpc.js"

type Outcome = Pick<MemoryRetry, "state" | "message">

const capacity: Outcome = {
  state: "blocked",
  message:
    "A background model is still rate-limited. Wait for the limit to clear. Backup models can help on future runs.",
}
const running: Outcome = {
  state: "blocked",
  message: "Memory work is already running. Try again when it finishes.",
}

async function retryExtraction(): Promise<Outcome> {
  const passes = await retryFailedExtractions()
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
      message: `${savedMessage}Some attempts still failed. Open Diagnostic details or ask the agent to run memory_inspect.`,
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
      message: saved
        ? `${savedMessage}Choose Consolidate now to update memory sooner.`
        : "Extraction finished. There was no new memory to save.",
    }
  }
  return {
    state: "blocked",
    message:
      "No failed sessions were eligible. Check that learning is on for the sessions and that they meet the idle and age limits.",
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
  return {
    state: "failed",
    message: prefix + "Consolidation still failed. Check the latest error before retrying again.",
  }
}

export async function retryFailedMemory(phase: MemoryRetryPhase): Promise<MemoryRetry> {
  const outcome = await (phase === "extraction" ? retryExtraction() : retryConsolidation())
  return { phase, ...outcome }
}
