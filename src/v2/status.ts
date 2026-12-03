import { MemoryStore, existingMemoryStores, PHASE2_COOLDOWN_MS, SHUTDOWN_JOB_ERROR } from "../store.js"
import { pluginOptions, getConfigWarnings } from "../options.js"
import { getAgentHealth } from "../agent-health.js"
import { isPhase2InFlight } from "../phase2.js"
import { isPluginShuttingDown } from "../lifecycle.js"
import { activeProviderCapacityBackoffs, isProviderCapacityBlocked, isProviderCapacityError } from "../ratelimit.js"
import { codexInteropBlockReason } from "../codex-interop.js"
import { redact } from "../redact.js"
import type { MemoryNotice, MemoryStatus } from "./status-rpc.js"
import { injectionTotals, sessionInjection } from "./injection.js"
import { memoryRoot } from "../paths.js"
import { readMigrationStatus } from "../migration.js"
import { peekSessionMemoryVersion } from "../session-version.js"
import { withMemoryVersion, writeMemoryVersions } from "../memory-version.js"
import { getV2DiscoveryStatus } from "./shim.js"

/** Read the same snapshots as memory_inspect; never claim or advance a job. */
export function readMemoryStatus(sessionID?: string | null, minConsolidatedThreads?: number): MemoryStatus {
  const sessionVersion = peekSessionMemoryVersion(sessionID)
  const store = withMemoryVersion(sessionVersion, () => new MemoryStore())
  const options = pluginOptions
  const now = Date.now()
  const writeVersions = writeMemoryVersions()
  const consolidating = isPhase2InFlight()
  const extractionBlocked = isProviderCapacityBlocked("phase1", options.extract_model, now)
  const consolidationBlocked = isProviderCapacityBlocked("phase2", options.consolidation_model, now)
  const staleBeforeSec = Math.floor(now / 1000) - options.max_rollout_age_days * 86_400
  const snapshots = existingMemoryStores().map((pipelineStore) => ({
    version: pipelineStore.version,
    stage1Count: pipelineStore.stage1OutputCount(),
    phase1: pipelineStore.stage1JobSnapshot(staleBeforeSec),
    phase2: pipelineStore.phase2JobSnapshot(),
  }))
  const nextRetry = (times: (number | null | undefined)[]): number | null => {
    const future = times.filter((time): time is number => time != null && time * 1000 > now)
    return future.length ? Math.min(...future) * 1000 : null
  }
  const pipelines = snapshots.map((pipeline) => {
    const cooldown =
      pipeline.phase2?.success_finished_at == null
        ? null
        : pipeline.phase2.success_finished_at * 1000 + PHASE2_COOLDOWN_MS
    return {
      version: pipeline.version,
      stage1Count: pipeline.stage1Count,
      extracting: pipeline.phase1.active_claims,
      phase2Status: pipeline.phase2?.status ?? null,
      lastError: pipeline.phase2?.last_error ? redact(pipeline.phase2.last_error) : null,
      phase2CooldownUntil: cooldown !== null && cooldown > now ? cooldown : null,
      ...(pipeline.phase2?.status === "running" && pipeline.phase2.lease_until != null
        ? { phase2LeaseUntil: pipeline.phase2.lease_until * 1000 }
        : {}),
      phase1RetryAt: nextRetry([pipeline.phase1.next_retry_at]),
      phase2RetryAt: nextRetry([pipeline.phase2?.retry_at]),
    }
  })
  const active = pipelines.filter((pipeline) => writeVersions.includes(pipeline.version))
  const phase2 = store.phase2JobSnapshot()
  const session = sessionInjection(sessionID)
  const total = injectionTotals()
  const retryAt = nextRetry([
    ...activeProviderCapacityBackoffs(now).map((backoff) => backoff.retry_at),
    ...active.flatMap((pipeline) =>
      [pipeline.phase1RetryAt, pipeline.phase2RetryAt].map((time) => (time === null ? null : time / 1000)),
    ),
  ])
  const warnings = [...getConfigWarnings()]
  const notices: MemoryNotice[] = []
  const notice = (entry: MemoryNotice) => {
    notices.push(entry.detail ? { ...entry, detail: redact(entry.detail).slice(0, 400) } : entry)
  }
  for (const detail of warnings) notice({ kind: "configuration", detail })
  const discoveryWarning = getV2DiscoveryStatus()?.warning
  if (options.generate_memories && discoveryWarning) {
    warnings.push(discoveryWarning)
    notice({ kind: "discovery", detail: discoveryWarning })
  }
  const health = getAgentHealth()
  if (options.generate_memories && health.observed) {
    // V2 extraction is sessionless; only the consolidator agent is used.
    for (const detail of health.agents.memorize.issues) {
      warnings.push(`memorize: ${detail}`)
      notice({ kind: "consolidator_setup", detail })
    }
  }
  if (phase2?.last_error) warnings.push("Consolidation failed; see memory_inspect for details.")
  for (const pipeline of active) {
    const { version, lastError } = pipeline
    if (!lastError) continue
    if (version !== sessionVersion) warnings.push(`${version}: consolidation failed; see memory_inspect.`)
    if (options.generate_memories && lastError !== SHUTDOWN_JOB_ERROR) {
      const capacityFailure = isProviderCapacityError(lastError)
      notice({
        kind: capacityFailure ? "provider_capacity" : "consolidation_failed",
        version,
        detail: lastError,
        ...(pipeline.phase2RetryAt != null ? { retryAt: pipeline.phase2RetryAt } : {}),
        ...(!capacityFailure || (!consolidationBlocked && pipeline.phase2RetryAt == null)
          ? { retryPhase: "consolidation" }
          : {}),
      })
    }
  }
  for (const { version, phase1 } of snapshots.filter((pipeline) => writeVersions.includes(pipeline.version))) {
    const prefix = `${version}: `
    const { backoff, due, provider_capacity: capacity } = phase1.by_failure_class
    const waitingError = phase1.recent_errors.find((error) => error.failure_class === "backoff")
    if (backoff > 0) {
      warnings.push(
        `${prefix}Extraction retry (${backoff} ${backoff === 1 ? "job" : "jobs"})${waitingError ? `: ${redact(waitingError.last_error).slice(0, 200)}` : "."}`,
      )
    }
    if (due > 0) warnings.push(`${prefix}Some extraction jobs are due to retry.`)
    if (phase1.latest_exhausted) warnings.push(`${prefix}Some extraction jobs exhausted their retries.`)
    if (capacity > 0) warnings.push(`${prefix}Some extraction jobs hit provider capacity limits.`)
    if (!options.generate_memories) continue

    if (phase1.latest_exhausted) {
      notice({
        kind: "extraction_exhausted",
        version,
        detail: phase1.latest_exhausted.last_error,
        sessionID: phase1.latest_exhausted.session_id,
        retryPhase: "extraction",
      })
    }
    if (backoff > 0 || due > 0) {
      const error = phase1.recent_errors.find((error) => error.failure_class === "due") ?? waitingError
      const retryAt = due > 0 ? null : nextRetry([phase1.next_retry_at])
      const capacityFailure = isProviderCapacityError(error?.last_error)
      notice({
        kind: capacityFailure ? "provider_capacity" : "extraction_retry",
        version,
        ...(error ? { detail: error.last_error } : {}),
        ...(retryAt !== null ? { retryAt } : {}),
        ...(!capacityFailure || (!extractionBlocked && retryAt === null) ? { retryPhase: "extraction" } : {}),
      })
    }
    const legacyCapacity = phase1.recent_errors.find((error) => error.failure_class === "provider_capacity")
    if (legacyCapacity) {
      const retryAt = nextRetry([legacyCapacity.retry_at])
      notice({
        kind: "provider_capacity",
        version,
        detail: legacyCapacity.last_error,
        ...(retryAt != null ? { retryAt } : {}),
        ...(!extractionBlocked && retryAt === null ? { retryPhase: "extraction" } : {}),
      })
    }
  }
  if (
    options.generate_memories &&
    !notices.some((entry) => entry.kind === "provider_capacity") &&
    (extractionBlocked || consolidationBlocked)
  ) {
    notice({ kind: "provider_capacity" })
  }
  let codexImport = false
  if (options.codex_interop.import) {
    for (const version of writeVersions) {
      const reason = withMemoryVersion(version, () => codexInteropBlockReason(options.codex_interop))
      if (reason) {
        warnings.push(`Codex import disabled (${version}): ${reason}`)
        notice({ kind: "codex_import", version, detail: reason })
      } else codexImport = true
    }
  }

  // A `running` row this process does not own is either another opencode
  // instance's live job or an orphaned lease (e.g. a server restart killed the
  // owner mid-run). Neither is "consolidating" here; surface it instead.
  const foreignLease = !consolidating && phase2?.status === "running" ? nextRetry([phase2.lease_until]) : null
  if (foreignLease !== null) {
    warnings.push(`Consolidation lease held by another process until ${new Date(foreignLease).toLocaleTimeString()}.`)
  }

  let activity: MemoryStatus["activity"] = "idle"
  if (isPluginShuttingDown()) activity = "stopping"
  else if (consolidating) activity = "consolidating"
  else if (active.some((pipeline) => pipeline.extracting > 0)) activity = "extracting"
  else if (!options.generate_memories) activity = options.use_memories ? "read_only" : "disabled"
  else if (retryAt !== null) activity = "retrying"
  else if (warnings.length > 0) activity = "error"

  return {
    activity,
    version: options.version,
    sessionVersion,
    pipelines,
    dualWrite: options.dual_write,
    ...readMigrationStatus(minConsolidatedThreads),
    useMemories: options.use_memories,
    generateMemories: options.generate_memories,
    extractModel: options.extract_model ?? null,
    consolidationModel: options.consolidation_model ?? null,
    codexImport,
    // finished_at on a failed attempt is NOT a successful consolidation.
    lastSuccessAt: phase2?.success_finished_at != null ? phase2.success_finished_at * 1000 : null,
    retryAt,
    warnings,
    notices,
    sessionMode: sessionID ? store.getMemoryMode(sessionID) : null,
    memoryRoot: memoryRoot(sessionVersion),
    injected: {
      sessionTokens: session.tokens,
      sessionRequests: session.requests,
      totalTokens: total.tokens,
      totalRequests: total.requests,
    },
  }
}
