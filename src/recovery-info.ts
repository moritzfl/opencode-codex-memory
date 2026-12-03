export const MEMORY_RETRY_PHASES = ["extraction", "consolidation"] as const
export const MEMORY_RETRY_STATES = ["running", "completed", "blocked", "failed"] as const
export type MemoryRetryPhase = (typeof MEMORY_RETRY_PHASES)[number]

export interface MemoryRetry {
  phase: MemoryRetryPhase
  state: (typeof MEMORY_RETRY_STATES)[number]
  message: string
  /** Distinct conversations successfully processed in an extraction retry. */
  conversationsProcessed?: number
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
  retryPhase?: MemoryRetryPhase
}

export function modelRecoveryGuidance(errors: string[], phase: MemoryRetryPhase) {
  const setting = phase === "extraction" ? "extract_model" : "consolidation_model"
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
