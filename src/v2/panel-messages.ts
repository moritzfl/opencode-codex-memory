import { hasConsolidationLease, remaining } from "./panel-status.js"
import { MEMORY_NOTICE_KINDS, type MemoryNotice, type MemoryRetryPhase, type MemoryStatus } from "./status-rpc.js"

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

export interface MemoryMessage {
  title: string
  description: string
  warning?: boolean
  help?: keyof typeof memoryHelp
  affectedSessionID?: string
  details?: MemoryNotice[]
  retryPhases?: MemoryRetryPhase[]
}

function modelHelp(notices: MemoryNotice[], setting: "extract_model" | "consolidation_model") {
  const errors = notices.map((notice) => notice.detail ?? "")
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

function retryDescription(times: number[], now: number): string {
  return times.every((time) => time > now)
    ? `Automatic retry can run ${remaining(Math.min(...times), now)}, when there’s OpenCode activity.`
    : "Automatic retry can run on the next OpenCode activity."
}

function noticeMessage(
  kind: MemoryNotice["kind"],
  details: MemoryNotice[],
  now: number,
  retryPhases: MemoryRetryPhase[],
  sessionID?: string,
): MemoryMessage {
  switch (kind) {
    case "extraction_exhausted": {
      const current = sessionID ? details.find((notice) => notice.sessionID === sessionID) : undefined
      const affected = current ?? details[0]
      const recovery = modelHelp(
        details.filter((notice) => notice.sessionID === affected?.sessionID),
        "extract_model",
      )
      const conversation = current ? "this conversation" : "an affected conversation"
      const nextStep = retryPhases.length
        ? "Retry a batch with the current background models. No new message is needed."
        : `After fixing the issue, send a new message in ${conversation} and let it go idle.`
      return {
        title: "Learning stopped for some sessions",
        description: `${recovery?.description ?? "Some conversations ran out of retries."} ${nextStep}`,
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
      const recovery = modelHelp(details, extraction ? "extract_model" : "consolidation_model")
      const times = details.map((notice) => notice.retryAt ?? 0)
      const waiting = times.every((time) => time > now)
      const retry = retryDescription(times, now)
      return {
        title: recovery ? `${phase} failed` : waiting ? `${phase} waiting to retry` : `${phase} can retry`,
        description: [
          recovery?.description ??
            (extraction ? "Learning from some sessions failed." : "The last memory update failed."),
          retry,
          retryPhases.length ? "You can retry now with the current models." : "",
        ]
          .filter(Boolean)
          .join(" "),
        help: recovery?.help ?? (extraction ? undefined : "troubleshooting"),
        warning: !!recovery,
        details,
      }
    }
    case "provider_capacity":
      return {
        title: "Provider rate limit or quota",
        description: details.every((notice) => (notice.retryAt ?? 0) > now)
          ? retryDescription(
              details.map((notice) => notice.retryAt ?? 0),
              now,
            )
          : retryPhases.length
            ? "If the provider allows requests again, retry with the current background models."
            : "Learning can resume when the provider allows requests again.",
        help: "backup",
        details,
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

  const shownRetries = new Set<MemoryRetryPhase>()
  const messages: MemoryMessage[] = MEMORY_NOTICE_KINDS.flatMap((kind) => {
    const notices = status.notices?.filter((notice) => notice.kind === kind) ?? []
    if (!notices.length) return []
    const retryPhases: MemoryRetryPhase[] = []
    if (status.manualRetry !== undefined) {
      for (const { retryPhase } of notices) {
        if (!retryPhase || shownRetries.has(retryPhase)) continue
        retryPhases.push(retryPhase)
        shownRetries.add(retryPhase)
      }
    }
    return [{ ...noticeMessage(kind, notices, now, retryPhases, sessionID), retryPhases }]
  })
  if (status.manualRetry?.state === "running")
    return [{ title: `Retrying ${status.manualRetry.phase}…`, description: status.manualRetry.message }, ...messages]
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
    if (messages.length) return messages.sort((a, b) => Number(!!b.warning) - Number(!!a.warning))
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
      ]
    }
    return [
      {
        title: "Idle",
        description: "OpenCode checks for eligible idle conversations on new activity.",
      },
    ]
  }

  return [
    status.useMemories
      ? { title: "Learning paused", description: "OpenCode can still use existing memories in conversations." }
      : { title: "Memory is off", description: "Turn on recall or learning below." },
    ...messages,
  ]
}
