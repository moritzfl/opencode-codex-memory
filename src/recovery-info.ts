export const MEMORY_RETRY_PHASES = ["extraction", "consolidation"] as const
export const MEMORY_RETRY_STATES = ["running", "completed", "blocked", "failed"] as const
export type MemoryRetryPhase = (typeof MEMORY_RETRY_PHASES)[number]

export interface MemoryRetry {
  phase: MemoryRetryPhase
  state: (typeof MEMORY_RETRY_STATES)[number]
  message: string
  /** Distinct conversations successfully processed in an extraction retry. */
  conversationsProcessed?: number
  conversationsFailed?: number
  conversationsSkipped?: number
  /** The manual update runs extraction plus consolidation; retry runs only one phase. */
  action?: "update"
}

export type MemoryRetryRequest = { ok: false; message: string } | { ok: true; completion: Promise<MemoryRetry> }

export function retryResultText(retry: MemoryRetry): string {
  const processed = retry.conversationsProcessed
  const failed = retry.conversationsFailed
  const skipped = retry.conversationsSkipped
  return [
    processed ? `${processed} ${processed === 1 ? "conversation" : "conversations"} processed.` : "",
    failed ? `${failed} ${failed === 1 ? "conversation" : "conversations"} still failed.` : "",
    skipped ? `${skipped} ${skipped === 1 ? "conversation was" : "conversations were"} not retried.` : "",
    retry.message,
  ]
    .filter(Boolean)
    .join(" ")
}

export type ExtractionQueue = {
  ready: number | null
  waitingForIdle: number
  unavailable: number
  checking?: boolean
  multipleBatches?: boolean
}

export function extractionQueueText(queue: ExtractionQueue): string {
  if (queue.ready === null)
    return queue.checking
      ? "Checking which conversations can be retried…"
      : "Couldn’t check which conversations are ready. Memory will check again on refresh."
  return (
    [
      `${queue.ready} ready to retry`,
      queue.waitingForIdle ? `${queue.waitingForIdle} waiting to go idle` : "",
      queue.unavailable ? `${queue.unavailable} unavailable or in backoff` : "",
    ]
      .filter(Boolean)
      .join(" · ") + "."
  )
}

export const MEMORY_NOTICE_KINDS = [
  "extraction_exhausted",
  "consolidator_setup",
  "configuration",
  "discovery",
  "codex_import",
  "consolidation_failed",
  "extraction_retry",
  "provider_capacity",
] as const

export interface MemoryNotice {
  kind: (typeof MEMORY_NOTICE_KINDS)[number]
  detail?: string
  version?: "v1" | "v2"
  phase?: MemoryRetryPhase
  /** Representative affected session, when extraction exhausted its retries. */
  sessionID?: string
  /** Unix milliseconds. An eligible automatic retry still needs host activity. */
  retryAt?: number
  /** Time this failure was recorded, in Unix milliseconds. */
  failedAt?: number
  /** All currently configured models for this phase are backed off until this time (Unix milliseconds). */
  providerBlockedUntil?: number
  retryPhase?: MemoryRetryPhase
}

export function modelRecoveryGuidance(errors: string[], phase: MemoryRetryPhase) {
  const setting = phase === "extraction" ? "extract_model" : "consolidation_model"
  if (
    phase === "extraction" &&
    errors.some((error) =>
      /^(?:JSON Parse error:|extraction response (?:contained (?:incomplete JSON|malformed JSON|no JSON object|multiple recap objects)|missing required fields))/.test(
        error,
      ),
    )
  ) {
    return {
      description: "The background model returned an incomplete or invalid memory recap. The conversation is intact.",
      help: "troubleshooting",
    } as const
  }
  if (errors.some((error) => /"statusCode"\s*:\s*401\b|\bunauthorized\b|invalid api key/i.test(error))) {
    return {
      description: "The provider rejected authentication. Reconnect the background model’s provider in OpenCode.",
      help: "providers",
    } as const
  }
  if (
    errors.some((error) =>
      /model (?:unavailable|not found)|ModelNotFoundError|no supported model is available/i.test(error),
    )
  ) {
    return {
      description: `A background model was unavailable. Check ${setting} and choose a model available in OpenCode.`,
      help: "models",
    } as const
  }
  if (errors.some((error) => /^prompt failed: .*"statusCode"\s*:\s*404\b/.test(error))) {
    return {
      description: `A model request returned HTTP 404. Check ${setting} and its provider in OpenCode.`,
      help: "models",
    } as const
  }
}
