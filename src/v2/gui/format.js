"use strict"

const activityLabels = {
  idle: "Idle",
  extracting: "Extracting",
  consolidating: "Consolidating",
  retrying: "Waiting to retry",
  error: "Needs attention",
  read_only: "Read only",
  disabled: "Disabled",
  stopping: "Stopping",
}

const collectionLabels = { all: "All", note: "Notes", skill: "Skills", recap: "Recaps" }
const itemLabels = {
  note: "Saved note",
  skill: "Learned skill",
  recap: "Session recap",
  summary: "Memory summary",
  handbook: "Handbook",
}

function isStatus(value) {
  return !!(
    value &&
    typeof value === "object" &&
    typeof value.activity === "string" &&
    typeof value.version === "string" &&
    typeof value.sessionVersion === "string" &&
    typeof value.useMemories === "boolean" &&
    typeof value.generateMemories === "boolean" &&
    Array.isArray(value.pipelines) &&
    Array.isArray(value.warnings) &&
    value.injected &&
    typeof value.injected === "object"
  )
}

function learnsFromConversation(status) {
  return status.sessionMode === "enabled" || (status.sessionMode == null && status.generateMemories)
}

function hasConsolidationLease(pipeline, now) {
  return pipeline.phase2Status === "running" && (pipeline.phase2LeaseUntil == null || pipeline.phase2LeaseUntil > now)
}

function isRunning(status, now = Date.now()) {
  if (!status) return false
  if (status.manualRetry?.state === "running") return true
  if (status.activity === "extracting" || status.activity === "consolidating") return true
  return (status.pipelines ?? []).some(
    (pipeline) => hasConsolidationLease(pipeline, now) || (pipeline.extracting ?? 0) > 0,
  )
}

function elapsed(time, now = Date.now()) {
  if (time == null) return "Never"
  const minutes = Math.max(0, Math.floor((now - time) / 60_000))
  if (minutes === 0) return "just now"
  if (minutes < 60) return `${minutes}m ago`
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h ago`
  return `${Math.floor(minutes / 1440)}d ago`
}

function remaining(time, now = Date.now()) {
  if (time == null) return "—"
  const minutes = Math.max(0, Math.ceil((time - now) / 60_000))
  if (minutes < 1) return "in <1m"
  if (minutes < 60) return `in ${minutes}m`
  if (minutes < 1440) return `in ${Math.floor(minutes / 60)}h ${minutes % 60}m`
  return `in ${Math.floor(minutes / 1440)}d`
}

function formatTokens(value) {
  const number = Number(value) || 0
  if (number >= 1_000_000) return `${(number / 1_000_000).toFixed(1)}M`
  if (number >= 1_000) return `${(number / 1_000).toFixed(1)}K`
  return String(number)
}

function diagnosticRows(status, now = Date.now()) {
  if (!status) return []
  const rows = [
    { label: "Memory version", value: `${status.sessionVersion} (default ${status.version})` },
    { label: "Learning pipelines", value: status.dualWrite ? "v1 + v2" : status.version },
    {
      label: "V2 readiness",
      value: `${status.v2Ready ? "Ready" : "Not ready"} · ${status.v2ConsolidatedThreads}/${status.minConsolidatedThreads} sessions`,
    },
  ]
  if (status.v2NotReadyReason) rows.push({ label: "V2 not ready", value: status.v2NotReadyReason })
  for (const pipeline of status.pipelines ?? []) {
    const version = String(pipeline.version).toUpperCase()
    const paused = !status.generateMemories || (!status.dualWrite && pipeline.version !== status.version)
    const extractionRetry = pipeline.phase1RetryAt != null && pipeline.phase1RetryAt > now
    const consolidationRetry = pipeline.phase2RetryAt != null && pipeline.phase2RetryAt > now
    rows.push(
      { label: `${version} recaps`, value: `${pipeline.stage1Count} stored` },
      {
        label: `${version} extraction`,
        value: pipeline.extracting
          ? `Running (${pipeline.extracting})`
          : paused
            ? "Paused"
            : extractionRetry
              ? `Retry ${remaining(pipeline.phase1RetryAt, now)}`
              : "Idle",
      },
      {
        label: `${version} consolidation`,
        value: hasConsolidationLease(pipeline, now)
          ? "Running"
          : paused
            ? "Paused"
            : consolidationRetry
              ? `Retry ${remaining(pipeline.phase2RetryAt, now)}`
              : pipeline.phase2Status === "pending"
                ? "Queued · next activity"
                : pipeline.phase2Status === "failed"
                  ? "Retry due"
                  : pipeline.phase2Status === "running"
                    ? "Interrupted · next activity"
                    : "Idle",
      },
    )
    if (pipeline.lastError) rows.push({ label: `${version} last error`, value: pipeline.lastError })
  }
  if (status.retryAt != null) rows.push({ label: "Next retry", value: remaining(status.retryAt, now) })
  return rows
}

function usageRows(status, sessionID) {
  if (!status?.injected) return []
  const injected = status.injected
  const average = injected.sessionRequests
    ? Math.round(injected.sessionTokens / injected.sessionRequests)
    : injected.totalRequests
      ? Math.round(injected.totalTokens / injected.totalRequests)
      : 0
  return [
    { label: "Block size", value: average ? `~${formatTokens(average)} tokens / request` : "—" },
    ...(sessionID
      ? [
          {
            label: "This session",
            value: `~${formatTokens(injected.sessionTokens)} tokens · ${injected.sessionRequests} req`,
          },
        ]
      : []),
    {
      label: "Since start",
      value: `~${formatTokens(injected.totalTokens)} tokens · ${injected.totalRequests} req`,
    },
  ]
}

function configRows(status) {
  if (!status) return []
  return [
    { label: "Extraction", value: status.extractModel || "Host default" },
    { label: "Consolidation", value: status.consolidationModel || "Host default" },
    { label: "Codex import", value: status.codexImport ? "On" : "Off" },
    { label: "Location", value: status.memoryRoot },
  ]
}

function retryPhases(status) {
  if (!status || status.manualRetry === undefined) return []
  return [...new Set((status.notices ?? []).map((notice) => notice.retryPhase).filter(Boolean))]
}

function headline(status, unavailable, now = Date.now()) {
  if (unavailable) {
    return {
      title: "Memory unavailable",
      description: status
        ? "Showing the last known status. Refresh to reconnect to the local OpenCode service."
        : "Refresh to reconnect to the local OpenCode service.",
      tone: "danger",
    }
  }
  if (!status)
    return { title: "Loading memory status…", description: "Reading the local memory service.", tone: undefined }
  if (status.activity === "stopping") {
    return { title: "Memory is stopping", description: "Wait for OpenCode to reconnect.", tone: "warning" }
  }
  if (status.manualRetry?.state === "running") {
    return {
      title: status.manualRetry.action === "update" ? "Updating memory…" : `Retrying ${status.manualRetry.phase}…`,
      description: status.manualRetry.message,
      tone: "accent",
    }
  }
  const running = isRunning(status, now)
  if (!status.generateMemories) {
    return running
      ? {
          title: "Pausing learning",
          description: "Current memory work is finishing. No new work will start.",
          tone: "warning",
        }
      : {
          title: status.useMemories ? "Learning paused" : "Memory is off",
          description: status.useMemories
            ? "OpenCode can still use existing memories in conversations."
            : "Turn on recall or learning in Settings.",
          tone: undefined,
        }
  }
  if (status.activity === "extracting") {
    return {
      title: "Learning from sessions",
      description: "Saving useful context from eligible conversations.",
      tone: "accent",
    }
  }
  if (status.activity === "consolidating") {
    return {
      title: "Consolidating memories",
      description: "Updating the memory files used for recall.",
      tone: "accent",
    }
  }
  if (status.activity === "retrying") {
    return {
      title: "Waiting to retry",
      description: `Automatic retry can run ${remaining(status.retryAt, now)}.`,
      tone: "warning",
    }
  }
  if (status.activity === "error" || status.warnings.length > 0 || (status.notices ?? []).length > 0) {
    const detail = status.warnings[0] ?? status.notices?.find((notice) => notice.detail)?.detail
    return {
      title: "Memory needs attention",
      description: detail || "Open Activity for diagnostics and retry actions.",
      tone: "warning",
    }
  }
  if (status.activity === "read_only") {
    return { title: "Read only", description: "Memory can be read, but this server cannot change it.", tone: undefined }
  }
  if (status.activity === "disabled") {
    return { title: "Memory is disabled", description: "Turn on recall or learning in Settings.", tone: undefined }
  }
  return {
    title: "Idle",
    description: "OpenCode checks for eligible idle conversations on new activity.",
    tone: undefined,
  }
}

function pillDetail(status, unavailable, now = Date.now()) {
  if (unavailable) return "Unavailable"
  if (!status) return "Loading…"
  if (status.manualRetry?.state === "running") {
    return status.manualRetry.action === "update" ? "Updating memory…" : `Retrying ${status.manualRetry.phase}…`
  }
  const running = isRunning(status, now)
  if (running && !status.generateMemories) return "Pausing learning"
  if (status.activity === "error" || status.warnings.length > 0) return "Needs attention"
  const learning = !status.generateMemories
    ? "off"
    : status.sessionMode === "disabled" || status.sessionMode === "polluted"
      ? "off here"
      : "on"
  return `Recall ${status.useMemories ? "on" : "off"} · learn ${learning}`
}

function pillTone(status, unavailable) {
  if (unavailable || status?.activity === "error") return "danger"
  if ((status?.warnings?.length ?? 0) > 0 || (status?.notices?.length ?? 0) > 0) return "warning"
  if (status?.useMemories || status?.generateMemories) return "success"
  return undefined
}

function itemLabel(kind, version) {
  return kind === "skill" && version === "v2" ? "Saved skill file" : itemLabels[kind] || kind
}

function emptyLibraryText(collection, version) {
  if (collection === "note") return "No saved notes yet. Add something you want OpenCode to remember."
  if (collection === "recap") return "No published recaps yet. They appear as eligible conversations are processed."
  if (collection === "skill") return "No learned skills here yet."
  return version === "v2"
    ? "No saved memory yet. Add a note now. The summary and recaps appear as conversations are processed."
    : "Nothing saved yet. Add your first note, or keep using OpenCode to build memory from past conversations."
}

function readerBody(item, text, page) {
  if (page !== 0) return text
  const body = text.trimStart()
  const first = body.split(/\r?\n/, 1)[0]
  return first === item.title || first === `# ${item.title}` ? body.slice(first.length).trimStart() : text
}

module.exports = {
  activityLabels,
  collectionLabels,
  configRows,
  diagnosticRows,
  elapsed,
  emptyLibraryText,
  formatTokens,
  headline,
  isRunning,
  isStatus,
  itemLabel,
  learnsFromConversation,
  pillDetail,
  pillTone,
  readerBody,
  remaining,
  retryPhases,
  usageRows,
}
