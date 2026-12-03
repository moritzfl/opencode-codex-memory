import { MemoryStore } from "./store.js"
import { runPhase1, type Phase1Result } from "./phase1.js"
import { isPhase2InFlight, runPhase2 } from "./phase2.js"
import { pluginOptions } from "./options.js"
import { memoryDbPath } from "./paths.js"
import { withMemoryVersion, writeMemoryVersions } from "./memory-version.js"
import { isPluginShuttingDown } from "./lifecycle.js"
import { recordDiagnostic } from "./diagnostics.js"
import { EXTENSION_RESOURCE_RETENTION_DAYS } from "./workspace.js"
import type { MemoryVersion } from "./options.js"
import type { SessionRow } from "./capture.js"

type CanStart = () => boolean
export type RetryBatches = Partial<Record<MemoryVersion, SessionRow[]>>

const extracting = new Set<string>()

export function isMemoryWorkInFlight(): boolean {
  return extracting.size > 0 || isPhase2InFlight()
}

async function extract(
  store: MemoryStore,
  currentSessionId?: string,
  retryFailed = false,
  canStart?: CanStart,
  selected?: SessionRow[],
): Promise<Phase1Result> {
  const key = memoryDbPath()
  if (extracting.has(key)) return { status: "already_running" }
  extracting.add(key)
  try {
    return await runPhase1(store, {
      maxAgeDays: pluginOptions.max_rollout_age_days,
      minIdleHours: pluginOptions.min_rollout_idle_hours,
      maxClaimed: pluginOptions.max_rollouts_per_startup,
      maxUnusedDays: pluginOptions.max_unused_days,
      excludeSession: currentSessionId,
      extractModel: pluginOptions.extract_model,
      retryFailed,
      canStart,
      selected,
    })
  } catch (err) {
    recordDiagnostic("error", "phase1", `${store.version}: ${String(err)}`)
    return { status: "failed" }
  } finally {
    extracting.delete(key)
  }
}

async function consolidate(
  store: MemoryStore,
  bypassCooldown: boolean,
  retryFailed = false,
  canStart?: CanStart,
): Promise<string> {
  try {
    const result = await runPhase2(store, {
      maxRaw: pluginOptions.max_raw_memories_for_consolidation,
      maxUnusedDays: pluginOptions.max_unused_days,
      extensionRetentionDays: EXTENSION_RESOURCE_RETENTION_DAYS,
      consolidationModel: pluginOptions.consolidation_model,
      codexInterop: pluginOptions.codex_interop,
      claudeImport: pluginOptions.claude_import,
      bypassCooldown,
      retryFailed,
      canStart,
    })
    if (!["already_running", "skipped_cooldown", "skipped_running", "skipped_no_failure"].includes(result.status)) {
      recordDiagnostic(
        ["succeeded", "no_workspace_changes"].includes(result.status) ? "info" : "warn",
        "phase2",
        `${store.version}: ${result.status}`,
      )
    }
    return result.status
  } catch (err) {
    recordDiagnostic("error", "phase2", `${store.version}: ${String(err)}`)
    return "failed"
  }
}

/** Codex start.rs: independently run phase 1 then phase 2 for each write version. */
export async function runMemoryPipeline(
  currentSessionId?: string,
  bypassCooldown = false,
  canStart?: CanStart,
): Promise<string[]> {
  if (!pluginOptions.generate_memories) return ["generation_disabled"]
  if (isPluginShuttingDown()) return ["shutting_down"]
  return Promise.all(
    writeMemoryVersions().map((version) =>
      withMemoryVersion(version, async () => {
        const store = new MemoryStore()
        const result = await extract(store, currentSessionId, false, canStart)
        if (result.status === "already_running") return "already_running"
        return consolidate(store, bypassCooldown, false, canStart)
      }).catch((err) => {
        recordDiagnostic("error", "pipeline", `${version}: ${String(err)}`)
        return "failed"
      }),
    ),
  )
}

export async function retryFailedExtractions(
  excludeSession?: string,
  selected?: RetryBatches,
  canStart?: CanStart,
): Promise<Phase1Result[]> {
  return Promise.all(
    writeMemoryVersions().map((version) =>
      withMemoryVersion(version, async () =>
        extract(new MemoryStore(), excludeSession, true, canStart, selected ? (selected[version] ?? []) : undefined),
      ).catch((err) => {
        recordDiagnostic("error", "phase1", `${version}: ${String(err)}`)
        return { status: "failed" as const }
      }),
    ),
  )
}

export async function runMemoryConsolidation(retryFailed = false, canStart?: CanStart): Promise<string[]> {
  if (!pluginOptions.generate_memories) return ["generation_disabled"]
  if (isPluginShuttingDown()) return ["shutting_down"]
  return Promise.all(
    writeMemoryVersions().map((version) =>
      withMemoryVersion(version, async () => consolidate(new MemoryStore(), false, retryFailed, canStart)).catch(
        (err) => {
          recordDiagnostic("error", "pipeline", `${version}: ${String(err)}`)
          return "failed"
        },
      ),
    ),
  )
}
