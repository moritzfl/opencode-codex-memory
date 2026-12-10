import { activeMemoryWork, hasConsolidationLease, remaining } from "./panel-status.js"
import { extractionQueueText, modelRecoveryGuidance } from "../recovery-info.js"
export { retryResultText } from "../recovery-info.js"
import {
  MEMORY_NOTICE_KINDS,
  type MemoryNotice,
  type MemoryRetry,
  type MemoryRetryPhase,
  type MemoryStatus,
} from "./status-rpc.js"

export const memoryHelp = {
  models: { label: "Background model setup", path: "configuration.md#choose-background-models" },
  providers: { label: "Open provider settings", path: null },
  backup: { label: "Set up backup models", path: "configuration.md#backup-models" },
  configuration: { label: "Memory configuration", path: "configuration.md#where-to-put-options" },
  service: { label: "Check the OpenCode service", path: "troubleshooting.md#check-opencodes-server" },
  troubleshooting: { label: "Troubleshooting", path: "troubleshooting.md#common-symptoms" },
  codex: { label: "Codex import setup", path: "integrations.md#sharing-memory-with-the-codex-cli" },
} as const

export function memoryHelpURL(help: keyof typeof memoryHelp): string | null {
  const page = memoryHelp[help].path
  return page === null ? null : `https://github.com/moritzfl/opencode-codex-memory/blob/main/docs/${page}`
}

export const retryLabels = {
  extraction: { action: "Retry extraction", result: "Extraction retry" },
  consolidation: { action: "Retry consolidation", result: "Consolidation retry" },
} satisfies Record<MemoryRetryPhase, { action: string; result: string }>

export function retryActionLabel(phase: MemoryRetryPhase, status?: MemoryStatus | null): string {
  return phase === "extraction" && status?.extractionBacklog?.historical
    ? "Retry next batch"
    : retryLabels[phase].action
}

export function retryResultLabel(retry: MemoryRetry): string {
  return retry.action === "update" ? "Memory update" : retryLabels[retry.phase].result
}

export function retryAllLabel(status?: MemoryStatus | null): string | undefined {
  const queue = status?.extractionQueue
  if (queue?.multipleBatches && queue.ready) return `Retry all eligible (${queue.ready})`
}

export function extractionRetryUnavailable(status?: MemoryStatus | null): boolean {
  const queue = status?.extractionQueue
  return !!queue && !queue.ready
}

export function noticeDetail(notice: MemoryNotice): string {
  const version = notice.version ? `${notice.version.toUpperCase()}: ` : ""
  const date = notice.failedAt === undefined ? "" : `${new Date(notice.failedAt).toLocaleString()} · `
  const history =
    notice.kind === "provider_capacity" && notice.providerBlockedUntil === undefined ? "Earlier provider error: " : ""
  return `${version}${date}${history}${notice.detail ?? ""}`
}

export interface MemoryMessage {
  title: string
  description: string
  warning?: boolean
  background?: boolean
  help?: keyof typeof memoryHelp
  affectedSessionID?: string
  details?: MemoryNotice[]
  retryPhases?: MemoryRetryPhase[]
  retryBlockedReason?: string
}

const retryWaitMessages = {
  retry: "A memory retry is already running. Wait for it to finish.",
  consolidation: "A background memory update is running. You can retry when it finishes.",
  extraction: "Memory is learning from sessions. You can retry when that finishes.",
}

function retryDescription(times: number[], now: number): string {
  return times.every((time) => time > now)
    ? `Automatic retry can run ${remaining(Math.min(...times), now)}, when there’s OpenCode activity.`
    : "Automatic retry can run on the next OpenCode activity."
}

function noticeMessage(
  kind: MemoryNotice["kind"],
  details: MemoryNotice[],
  now: number,
  offersRetry: boolean,
  retryBlockedReason: string | undefined,
  queueGated: boolean,
  status: MemoryStatus,
  sessionID?: string,
): MemoryMessage {
  const canRetry = offersRetry && !retryBlockedReason
  switch (kind) {
    case "extraction_exhausted": {
      const current = sessionID ? details.find((notice) => notice.sessionID === sessionID) : undefined
      const affected = current ?? details[0]
      const backlog = status.extractionBacklog
      if (backlog?.historical) {
        const count = backlog.count
        const remaining =
          count === 1
            ? "1 conversation still has an earlier failure."
            : `${count} conversations still have earlier failures.`
        return {
          title: "Earlier extraction failures",
          description: `${remaining} Memory has processed other conversations since then.${canRetry ? " You can retry in batches." : ""}`,
          affectedSessionID: current ? undefined : affected?.sessionID,
          details,
        }
      }
      const recovery = modelRecoveryGuidance(
        details.filter((notice) => notice.sessionID === affected?.sessionID).map((notice) => notice.detail ?? ""),
        "extraction",
      )
      const conversation = current ? "this conversation" : "an affected conversation"
      const nextStep = canRetry
        ? "Retry a batch with the current background models. No new message is needed."
        : offersRetry
          ? undefined
          : status.manualRetry !== undefined
            ? "Wait for the provider limit to clear before retrying."
            : `After fixing the issue, send a new message in ${conversation} and let it go idle.`
      return {
        title: "Learning stopped for some sessions",
        description: [recovery?.description ?? "Some conversations ran out of retries.", nextStep]
          .filter(Boolean)
          .join(" "),
        help: recovery?.help ?? "troubleshooting",
        warning: true,
        affectedSessionID: current ? undefined : affected?.sessionID,
        details,
      }
    }
    case "extraction_retry":
    case "consolidation_failed": {
      const extraction = kind === "extraction_retry"
      const phase = extraction ? "Extraction" : "Consolidation"
      const recovery = modelRecoveryGuidance(
        details.map((notice) => notice.detail ?? ""),
        extraction ? "extraction" : "consolidation",
      )
      const times = details.map((notice) => notice.retryAt ?? 0)
      const failed = recovery || (retryBlockedReason && !queueGated)
      const waiting = queueGated || times.every((time) => time > now)
      const retry = retryDescription(times, now)
      return {
        title: `${phase} ${failed ? "failed" : waiting ? "waiting to retry" : "can retry"}`,
        description: [
          recovery?.description ??
            (extraction ? "Learning from some sessions failed." : "The last memory update failed."),
          offersRetry && retryBlockedReason ? "" : retry,
          canRetry ? "You can retry now with the current models." : "",
        ]
          .filter(Boolean)
          .join(" "),
        help: recovery?.help ?? (extraction ? undefined : "troubleshooting"),
        warning: !!recovery,
        details,
      }
    }
    case "provider_capacity": {
      const blockedUntil = details.flatMap(({ providerBlockedUntil }) =>
        providerBlockedUntil !== undefined && providerBlockedUntil > now ? [providerBlockedUntil] : [],
      )
      if (blockedUntil.length) {
        const phases = new Set(details.map((notice) => notice.phase))
        const models = phases.size > 1 ? "background" : phases.has("consolidation") ? "consolidation" : "extraction"
        return {
          title: "Waiting for background models",
          description: `All configured ${models} models are in backoff after provider limits. ${retryDescription(blockedUntil, now)}`,
          help: "backup",
          warning: true,
          details,
        }
      }
      return {
        title: "Pending retries",
        description: "These jobs are queued after earlier attempts. They can run when eligible.",
        background: true,
        details,
      }
    }
    case "configuration":
      return {
        title: "Check memory configuration",
        description: "OpenCode ignored or adjusted some memory options. Correct the options listed below.",
        help: "configuration",
        warning: true,
        details,
      }
    case "consolidator_setup":
      return {
        title: "Memory agent needs attention",
        description: "Check for overrides of the memorize agent. Restore the plugin's default agent permissions.",
        help: "troubleshooting",
        warning: true,
        details,
      }
    case "discovery":
      return {
        title: "Learning is limited to recent activity",
        description:
          "Memory can only see conversations this server has observed. Check the OpenCode service to restore access to past sessions.",
        help: "service",
        warning: true,
        details,
      }
    case "codex_import":
      return {
        title: "Codex import is blocked",
        description: "Check the Codex home and memory paths. OpenCode can still learn from its own conversations.",
        help: "codex",
        warning: true,
        details,
      }
  }
}

export function memoryMessages(status: MemoryStatus, now: number, sessionID?: string): MemoryMessage[] {
  if (status.activity === "stopping")
    return [{ title: "Memory is stopping", description: "Wait for OpenCode to reconnect." }]

  const work = activeMemoryWork(status, now)
  if (!status.generateMemories && work)
    return [
      {
        title: "Pausing learning",
        description: "Current memory work is finishing. No new batches or consolidation will start.",
      },
    ]
  const retryBlockedReason = !status.generateMemories
    ? "Turn on Learn from sessions to retry."
    : work
      ? retryWaitMessages[work]
      : undefined
  const shownRetries = new Set<MemoryRetryPhase>()
  const groups = MEMORY_NOTICE_KINDS.flatMap((kind) => {
    const notices = status.notices?.filter((notice) => notice.kind === kind) ?? []
    if (kind !== "provider_capacity") return [notices]
    return [
      notices.filter((notice) => (notice.providerBlockedUntil ?? 0) > now),
      notices.filter((notice) => (notice.providerBlockedUntil ?? 0) <= now && notice.detail),
    ]
  })
  const messages = groups
    .filter((notices) => notices.length > 0)
    .map((notices): MemoryMessage => {
      const kind = notices[0]!.kind
      const retryPhases: MemoryRetryPhase[] = []
      if (status.manualRetry !== undefined) {
        for (const { retryPhase } of notices) {
          if (!retryPhase || shownRetries.has(retryPhase)) continue
          retryPhases.push(retryPhase)
          shownRetries.add(retryPhase)
        }
      }
      const offersRetry = retryPhases.length > 0
      const queue = retryPhases.includes("extraction") ? status.extractionQueue : undefined
      const queueGated = !retryBlockedReason && !!queue && !queue.ready
      const blocked = retryBlockedReason ?? (queue && !queue.ready ? extractionQueueText(queue) : undefined)
      const message = noticeMessage(kind, notices, now, offersRetry, blocked, queueGated, status, sessionID)
      return {
        ...message,
        description: queue?.ready ? `${message.description} ${extractionQueueText(queue)}` : message.description,
        retryPhases,
        retryBlockedReason: offersRetry ? blocked : undefined,
      }
    })
  if (status.manualRetry?.state === "running")
    return [
      {
        title: status.manualRetry.action === "update" ? "Updating memory…" : `Retrying ${status.manualRetry.phase}…`,
        description: status.manualRetry.message,
      },
      ...messages,
    ]
  if (status.generateMemories) {
    const active = status.pipelines.filter((pipeline) => status.dualWrite || pipeline.version === status.version)
    if (status.activity === "consolidating") {
      messages.unshift({ title: "Consolidating memories", description: "Updating the memory files used for recall." })
    } else if (status.activity === "extracting") {
      messages.unshift({
        title: "Learning from sessions",
        description: "Saving useful context from eligible conversations.",
      })
    } else if (active.some((pipeline) => hasConsolidationLease(pipeline, now))) {
      messages.unshift({
        title: "Waiting for consolidation",
        description: "A consolidation lock is active. Wait for the run to finish or for the lock to expire.",
      })
    }
    if (messages.some((message) => !message.background))
      return messages.sort(
        (a, b) => Number(!!a.background) - Number(!!b.background) || Number(!!b.warning) - Number(!!a.warning),
      )
    if (status.notices === undefined && status.activity === "error")
      return [
        {
          title: "Check memory status",
          description: "See the reported warnings, or ask the agent to run memory_inspect for recent errors.",
          warning: true,
          help: "troubleshooting",
        },
      ]
    if (status.notices === undefined && status.activity === "retrying")
      return [
        {
          title: "Waiting to retry",
          description: retryDescription([status.retryAt ?? 0], now),
        },
      ]

    const queued = active.filter((pipeline) => pipeline.phase2Status === "pending")
    if (queued.length) {
      const cooldowns = queued.map((pipeline) => pipeline.phase2CooldownUntil ?? 0)
      return [
        {
          title: "Consolidation queued",
          description: cooldowns.every((time) => time > now)
            ? `Cooldown ends ${remaining(Math.min(...cooldowns), now)}. OpenCode can update memory on activity after that.`
            : "OpenCode can update memory on the next conversation activity or when a session goes idle.",
        },
        ...messages,
      ]
    }
    return [
      {
        title: "Idle",
        description: "OpenCode checks for eligible idle conversations on new activity.",
      },
      ...messages,
    ]
  }

  return [
    status.useMemories
      ? { title: "Learning paused", description: "OpenCode can still use existing memories in conversations." }
      : { title: "Memory is off", description: "Turn on recall or learning in Settings." },
    ...messages,
  ]
}
