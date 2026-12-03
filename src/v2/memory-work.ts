import { cachedRecentSessions, filterEligibleSessions, listRecentSessions, type SessionRow } from "../capture.js"
import { getDiscoveryStatus } from "../diagnostics.js"
import { isPluginShuttingDown } from "../lifecycle.js"
import { writeMemoryVersions } from "../memory-version.js"
import { pluginOptions } from "../options.js"
import type { Phase1Result } from "../phase1.js"
import { retryFailedExtractions, type RetryBatches } from "../pipeline.js"
import { isProviderCapacityBlocked } from "../ratelimit.js"
import type { ExtractionQueue, MemoryRetryPhase } from "../recovery-info.js"
import { requestMemoryRetry, type ExtractionRetry } from "../retry.js"
import { existingMemoryStores, SCAN_LIMIT, stage1ProviderBackoff } from "../store.js"

let learningEpoch = 0
const retryOrder = new Map<string, number>()
let order = 0
let preview: Promise<void> | undefined
let previewFailedAt = -Infinity

export function pauseMemoryLearning(): void {
  learningEpoch++
}

export function memoryLearningPermit(): () => boolean {
  const epoch = learningEpoch
  return () => epoch === learningEpoch && pluginOptions.generate_memories
}

export function clearRetryQueue(): void {
  retryOrder.clear()
  order = 0
  previewFailedAt = -Infinity
}

function planExtraction(rows: SessionRow[], excludeSession?: string) {
  const now = Date.now()
  const rowsByID = new Map(rows.map((row) => [row.id, row]))
  const candidates: RetryBatches = {}
  const ready = new Set<string>()
  const waitingForIdle = new Set<string>()
  const failed = new Set<string>()
  const writers = writeMemoryVersions()
  const capacityBlocked = isProviderCapacityBlocked("phase1", pluginOptions.extract_model, now)
  for (const store of existingMemoryStores()) {
    if (!writers.includes(store.version)) continue
    const candidateRows: SessionRow[] = []
    for (const job of store.stage1RetryJobs()) {
      const id = job.job_key
      if (id === excludeSession || store.getMemoryMode(id) === "disabled" || store.isPolluted(id)) continue
      failed.add(id)
      const row = rowsByID.get(id)
      if (!row || capacityBlocked || stage1ProviderBackoff(job, Math.floor(now / 1000))) continue
      candidateRows.push(row)
    }
    const eligibility = {
      maxAgeDays: pluginOptions.max_rollout_age_days,
      minIdleHours: pluginOptions.min_rollout_idle_hours,
    }
    const inWindow = filterEligibleSessions(candidateRows, store, { ...eligibility, minIdleHours: 0 }, now)
    const available = filterEligibleSessions(inWindow, store, eligibility, now)
    const availableIDs = new Set(available.map(({ id }) => id))
    for (const { id } of available) ready.add(id)
    for (const { id } of inWindow) if (!availableIDs.has(id)) waitingForIdle.add(id)
    candidates[store.version] = available.sort((a, b) => b.updated_at - a.updated_at)
  }
  for (const id of ready) waitingForIdle.delete(id)
  return {
    candidates,
    counts: {
      ready: ready.size,
      waitingForIdle: waitingForIdle.size,
      unavailable: failed.size - ready.size - waitingForIdle.size,
      multipleBatches: writers.some(
        (version) => (candidates[version]?.length ?? 0) > pluginOptions.max_rollouts_per_startup,
      ),
    } satisfies ExtractionQueue,
  }
}

export async function inspectExtractionQueue(excludeSession?: string): Promise<ExtractionQueue> {
  const rows = await listRecentSessions(SCAN_LIMIT, true)
  return getDiscoveryStatus()?.ok === false
    ? { ready: null, waitingForIdle: 0, unavailable: 0 }
    : planExtraction(rows, excludeSession).counts
}

export function requestV2MemoryRetry(phase: MemoryRetryPhase, excludeSession?: string, all = false) {
  const canStart = memoryLearningPermit()
  return requestMemoryRetry(phase, excludeSession, {
    canStart,
    all,
    extraction: (progress) => runExtractionRetries(all, canStart, progress, excludeSession),
  })
}

/** Status stays responsive while an uncached host session list is being fetched. */
export function extractionQueue(onChange: () => void): ExtractionQueue {
  const rows = cachedRecentSessions()
  if (rows) return planExtraction(rows).counts
  if (!preview && Date.now() - previewFailedAt >= 30_000) {
    preview = listRecentSessions()
      .then(() => {
        if (!cachedRecentSessions()) previewFailedAt = Date.now()
      })
      .finally(() => {
        preview = undefined
        onChange()
      })
  }
  return { ready: null, waitingForIdle: 0, unavailable: 0, checking: !!preview }
}

async function runExtractionRetries(
  all: boolean,
  canStart: () => boolean,
  progress: (message: string) => void,
  excludeSession?: string,
): ReturnType<ExtractionRetry> {
  const passes: Phase1Result[] = []
  const remaining = new Set<string>()
  const attempted = new Set<string>()
  const writers = writeMemoryVersions()
  let total: number | undefined
  const finish = (status?: "shutting_down" | "generation_disabled" | "provider_capacity" | "discovery_failed") => {
    if (status) passes.push({ status })
    return { passes, targetCount: all ? total : undefined }
  }

  while (true) {
    if (isPluginShuttingDown()) return finish("shutting_down")
    if (!canStart()) return finish("generation_disabled")
    if (isProviderCapacityBlocked("phase1", pluginOptions.extract_model)) return finish("provider_capacity")
    const rows = await listRecentSessions(SCAN_LIMIT, true)
    if (getDiscoveryStatus()?.ok === false) return finish("discovery_failed")
    if (!canStart()) return finish("generation_disabled")
    const { candidates, counts } = planExtraction(rows, excludeSession)
    if (total === undefined) {
      total = counts.ready
      for (const version of writers) for (const row of candidates[version] ?? []) remaining.add(`${version}:${row.id}`)
      if (all && total > 0) progress(`Retrying ${total} eligible conversations in batches.`)
    }
    const selected: RetryBatches = {}
    for (const version of writers) {
      const key = (row: SessionRow) => `${version}:${row.id}`
      const rank = (row: SessionRow) => retryOrder.get(key(row)) ?? 0
      const batch = (candidates[version] ?? [])
        .filter((row) => remaining.has(key(row)))
        .sort((a, b) => rank(a) - rank(b))
        .slice(0, pluginOptions.max_rollouts_per_startup)
      for (const row of batch) {
        remaining.delete(key(row))
        retryOrder.delete(key(row))
        retryOrder.set(key(row), ++order)
      }
      selected[version] = batch
    }
    while (retryOrder.size > 2 * SCAN_LIMIT) retryOrder.delete(retryOrder.keys().next().value!)
    if (!writers.some((version) => selected[version]?.length)) break
    const batchResults = await retryFailedExtractions(excludeSession, selected, canStart)
    passes.push(...batchResults)
    for (const result of batchResults) {
      if (result.status !== "completed") continue
      for (const id of [...result.retried, ...result.retryFailures]) attempted.add(id)
    }
    if (!all || batchResults.some((result) => result.status === "already_running")) break
    progress(`${attempted.size} of ${total} conversations attempted. Rechecking the remaining batch.`)
    if (remaining.size === 0) break
  }
  return finish()
}
