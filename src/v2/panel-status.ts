import { createSignal, onCleanup } from "solid-js"
import { isMemoryStatus, type MemoryStatus } from "./status-rpc.js"

export const activityLabels: Record<MemoryStatus["activity"], string> = {
  idle: "Idle",
  extracting: "Extracting",
  consolidating: "Consolidating",
  retrying: "Waiting to retry",
  error: "Needs attention",
  read_only: "Read only",
  disabled: "Disabled",
  stopping: "Stopping",
}

export function learnsFromConversation(status: MemoryStatus): boolean {
  return status.sessionMode === "enabled" || (status.sessionMode === null && status.generateMemories)
}

/** Keep the last good snapshot on disconnect; ignore late replies and abort on close. */
export function watchMemoryStatus(
  read: (signal: AbortSignal) => Promise<unknown>,
  subscribe: (listener: () => void) => () => void,
) {
  const [status, setStatus] = createSignal<MemoryStatus | null>(null)
  const [unavailable, setUnavailable] = createSignal(false)
  const [refreshing, setRefreshing] = createSignal(false)
  const [updatedAt, setUpdatedAt] = createSignal(Date.now())
  const lifetime = new AbortController()
  let revision = 0
  const refresh = async () => {
    const request = ++revision
    setRefreshing(true)
    try {
      const next = await read(AbortSignal.any([lifetime.signal, AbortSignal.timeout(5_000)]))
      if (lifetime.signal.aborted || request !== revision) return
      if (!isMemoryStatus(next)) {
        setUnavailable(true)
        return
      }
      setStatus(next)
      setUpdatedAt(Date.now())
      setUnavailable(false)
    } catch {
      if (!lifetime.signal.aborted && request === revision) setUnavailable(true)
    } finally {
      if (!lifetime.signal.aborted && request === revision) setRefreshing(false)
    }
  }
  const unsubscribe = subscribe(() => void refresh())
  const timer = setInterval(() => void refresh(), 30_000)
  onCleanup(() => {
    lifetime.abort()
    clearInterval(timer)
    unsubscribe()
  })
  void refresh()
  return { status, unavailable, refreshing, updatedAt, refresh, signal: lifetime.signal }
}

export function hasConsolidationLease(pipeline: MemoryStatus["pipelines"][number], now: number): boolean {
  return pipeline.phase2Status === "running" && (pipeline.phase2LeaseUntil == null || pipeline.phase2LeaseUntil > now)
}

export function activeMemoryWork(status: MemoryStatus, now: number) {
  if (status.manualRetry?.state === "running" && status.manualRetry.action !== "update") return "retry"
  if (status.activity === "consolidating") return "consolidation"
  if (status.activity === "extracting") return "extraction"
  if (status.manualRetry?.state === "running") return "consolidation"
  if (status.pipelines.some((pipeline) => hasConsolidationLease(pipeline, now))) return "consolidation"
  if (status.pipelines.some((pipeline) => pipeline.extracting > 0)) return "extraction"
}

export function isMemoryRunning(status: MemoryStatus, now = Date.now()): boolean {
  return activeMemoryWork(status, now) !== undefined
}

export function elapsed(time: number, now: number): string {
  const minutes = Math.max(0, Math.floor((now - time) / 60_000))
  if (minutes === 0) return "just now"
  if (minutes < 60) return `${minutes}m ago`
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h ago`
  return `${Math.floor(minutes / 1440)}d ago`
}

export function remaining(time: number | null | undefined, now: number): string {
  if (time == null) return "—"
  const minutes = Math.max(0, Math.ceil((time - now) / 60_000))
  if (minutes < 1) return "in <1m"
  if (minutes < 60) return `in ${minutes}m`
  if (minutes < 1440) return `in ${Math.floor(minutes / 60)}h ${minutes % 60}m`
  return `in ${Math.floor(minutes / 1440)}d`
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`
  return String(n)
}

export type StatusRow = { label: string; value: string; tone?: "ok" | "warn" | "muted" }

function pipelineRows(s: MemoryStatus, now: number): StatusRow[] {
  return s.pipelines.flatMap((pipeline): StatusRow[] => {
    const version = pipeline.version.toUpperCase()
    const paused = !s.generateMemories || (!s.dualWrite && pipeline.version !== s.version)
    const extractionRetry = pipeline.phase1RetryAt != null && pipeline.phase1RetryAt > now
    const consolidationRetry = pipeline.phase2RetryAt != null && pipeline.phase2RetryAt > now
    const cooldown = pipeline.phase2CooldownUntil != null && pipeline.phase2CooldownUntil > now
    const earlierProviderError = s.notices?.some(
      (notice) =>
        notice.kind === "provider_capacity" &&
        notice.phase === "consolidation" &&
        notice.version === pipeline.version &&
        (notice.providerBlockedUntil ?? 0) <= now,
    )
    const consolidationTone: StatusRow["tone"] = pipeline.lastError && !earlierProviderError ? "warn" : "muted"
    const consolidation =
      pipeline.phase2Status === "pending" ? "Queued" : pipeline.phase2Status === "failed" ? "Retry due" : "Idle"
    return [
      { label: `${version} recaps`, value: `${pipeline.stage1Count} stored`, tone: "muted" },
      {
        label: `${version} extraction`,
        value: pipeline.extracting
          ? `Running (${pipeline.extracting})`
          : paused
            ? "Paused"
            : extractionRetry
              ? `Retry ${remaining(pipeline.phase1RetryAt, now)}`
              : "Idle",
        tone: extractionRetry && !paused ? "warn" : "muted",
      },
      {
        label: `${version} consolidation`,
        value: hasConsolidationLease(pipeline, now)
          ? "Running"
          : paused
            ? "Paused"
            : consolidationRetry
              ? `Retry ${remaining(pipeline.phase2RetryAt, now)}`
              : cooldown
                ? `${consolidation} · cooldown ends ${remaining(pipeline.phase2CooldownUntil, now)}`
                : pipeline.phase2Status === "pending"
                  ? "Queued · next activity"
                  : pipeline.phase2Status === "running"
                    ? "Interrupted · next activity"
                    : consolidation,
        tone: consolidationTone,
      },
      ...(pipeline.lastError
        ? [
            {
              label: `${version} ${earlierProviderError ? "earlier provider error" : "last error"}`,
              value: pipeline.lastError,
              tone: consolidationTone,
            },
          ]
        : []),
    ]
  })
}

export function diagnosticRows(s: MemoryStatus, now: number): StatusRow[] {
  return [
    { label: "Memory version", value: `${s.sessionVersion} (default ${s.version})` },
    { label: "Learning pipelines", value: s.dualWrite ? "v1 + v2" : s.version },
    {
      label: "V2 readiness",
      value: `${s.v2Ready ? "Ready" : "Not ready"} · ${s.v2ConsolidatedThreads}/${s.minConsolidatedThreads} sessions`,
      tone: s.v2Ready ? "ok" : "muted",
    },
    ...(s.v2NotReadyReason ? [{ label: "V2 not ready", value: s.v2NotReadyReason, tone: "muted" as const }] : []),
    ...(s.v2SummaryBytes !== undefined
      ? [
          {
            label: "V2 summary",
            value:
              s.v2SummaryBytes === null
                ? "Unreadable"
                : s.v2InjectedSummaryBytes != null
                  ? `${s.v2SummaryBytes} bytes on disk · ${s.v2InjectedSummaryBytes} injected${s.v2SummaryBytes >= 10000 ? " (capped)" : ""}`
                  : `${s.v2SummaryBytes} UTF-8 bytes`,
            tone: "muted" as const,
          },
        ]
      : []),
    ...pipelineRows(s, now),
  ]
}

export function statusRows(s: MemoryStatus, now: number): StatusRow[] {
  return [
    { label: "Activity", value: activityLabels[s.activity] },
    ...diagnosticRows(s, now),
    { label: "Use memories", value: s.useMemories ? "On" : "Off", tone: s.useMemories ? "ok" : "muted" },
    {
      label: "Learn from sessions",
      value: s.generateMemories ? "On" : "Off",
      tone: s.generateMemories ? "ok" : "muted",
    },
    ...(s.sessionMode
      ? [
          {
            label: "This session",
            value:
              s.sessionMode === "enabled"
                ? s.generateMemories
                  ? "Eligible for learning"
                  : "Eligible (learning paused)"
                : s.sessionMode === "disabled"
                  ? "Not learning"
                  : "Excluded (external context)",
            tone: (s.sessionMode === "enabled" && s.generateMemories ? "ok" : "muted") as StatusRow["tone"],
          },
        ]
      : []),
    { label: "Last consolidated", value: s.lastSuccessAt == null ? "Never" : elapsed(s.lastSuccessAt, now) },
    ...(s.retryAt == null ? [] : [{ label: "Next retry", value: remaining(s.retryAt, now), tone: "warn" as const }]),
  ]
}

export function usageRows(s: MemoryStatus, sessionID?: string): StatusRow[] {
  const inj = s.injected
  const per =
    inj.sessionRequests > 0
      ? Math.round(inj.sessionTokens / inj.sessionRequests)
      : inj.totalRequests > 0
        ? Math.round(inj.totalTokens / inj.totalRequests)
        : 0
  return [
    { label: "Block size", value: per ? `~${formatTokens(per)} tokens / request` : "—" },
    ...(sessionID
      ? [{ label: "This session", value: `~${formatTokens(inj.sessionTokens)} tokens · ${inj.sessionRequests} req` }]
      : []),
    { label: "Since start", value: `~${formatTokens(inj.totalTokens)} tokens · ${inj.totalRequests} req` },
  ]
}

export function configRows(s: MemoryStatus): StatusRow[] {
  return [
    { label: "Extraction", value: s.extractModel ?? "Host default" },
    { label: "Consolidation", value: s.consolidationModel ?? "Host default" },
    { label: "Codex import", value: s.codexImport ? "On" : "Off", tone: s.codexImport ? "ok" : "muted" },
    { label: "Location", value: s.memoryRoot },
  ]
}
