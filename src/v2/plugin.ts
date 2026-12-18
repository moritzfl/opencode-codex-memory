/**
 * opencode2 plugin setup.
 *
 * The shared pipeline (phase1/phase2/capture/llm/…) runs unchanged on top of
 * the pipeline client shim (./shim.ts). This module translates OpenCode 2 host
 * surfaces into the calls the pipeline expects:
 *
 * - prompt hook        → turn-start stamp + phase-1 pump
 * - context hook       → memory injection + citation record/strip
 * - tool.hook("execute.before") → external-context pollution mark
 * - execution.succeeded→ phase-1 pump
 * - agent.transform    → memorize sub-agent provisioning
 * - tool.transform     → memory tool registration
 *
 * Known V2 adaptations (see ARCHITECTURE.md): global session reads prefer the
 * host context and fall back to the registered public service for isolated
 * servers; routing state lives in host session metadata; finalized citations
 * are accounted from durable text events and stripped from model-bound
 * context; config documents are adapted for the shared model resolver.
 */
import { ensureMemoryLayout, buildMemorySystemPrompt, invalidateCache } from "../source.js"
import { stripCitations, extractCitedSessionIds, hasCitationMarkup } from "../citation.js"
import { MemoryStore, existingMemoryStores } from "../store.js"
import { resetDbForBoot, retireDb } from "../db.js"
import { runMemoryPipeline, runMemoryConsolidation } from "../pipeline.js"
import { sessionMemoryVersion, withSessionMemoryVersion } from "../session-version.js"
import {
  setPluginInput,
  setSubSessionDirectory,
  cleanupOldSubSessions,
  isMemorySubSession,
  abortActiveSubSessions,
} from "../llm.js"
import { pluginOptions, reserveMemoryConfig } from "../options.js"
import { beginPluginShutdown, isPluginShuttingDown, resetPluginLifecycle } from "../lifecycle.js"
import { externalContextClassifier } from "../host-client.js"
import { resetAgentHealth } from "../agent-health.js"
import { applyPluginOptions } from "../options-runtime.js"
import { handleSessionDeleted } from "../session-actions.js"
import { setV2Context, buildPipelineClient, rememberV2Session, localMcpStatus, type V2Context } from "./shim.js"
import { ensureV2Agents } from "./agents.js"
import { buildV2Tools } from "./tools.js"
import {
  drainSessionStateWrites,
  flushSessionState,
  forgetSessionState,
  hydrateSessionState,
  resetSessionStateForTest,
  SESSION_METADATA_KEY,
  setSessionStateHost,
  type SessionStateHost,
} from "../session-state.js"
import { applyConsolidationServiceTier } from "./service-tier.js"
import { performMemoryReset } from "../../tools/control.js"
import { guardMemorySearchTools } from "./search-sandbox.js"
import { isMemoryRetryPhase, MemoryStatusRpc } from "./status-rpc.js"
import { readMemoryStatus } from "./status.js"
import { listMemory, readMemoryItem, savePanelNote } from "./library.js"
import {
  clearMemoryRetryResult,
  memoryRetryStatus,
  onMemoryRetryChanged,
  requestMemoryUpdate,
  waitForMemoryRetry,
} from "../retry.js"
import {
  clearRetryQueue,
  extractionQueue,
  memoryLearningPermit,
  pauseMemoryLearning,
  requestV2MemoryRetry,
} from "./memory-work.js"
import { recordInjection, resetInjectionStats } from "./injection.js"
import { overlayV2CitationInstructions } from "./citation-overlay.js"
import { estimateTokens } from "../token.js"
import { asError, markRestartRequired } from "../restart-error.js"

const backgroundTasks = new Set<Promise<void>>()
const statusListeners = new Set<() => void>()
const RETRY_RESULT_LIFETIME_MS = 2 * 60_000

/**
 * The V2 host runs one plugin instance per location and evicts idle locations
 * independently. `setupRuntimeOwner` delegates fresh loader generations to one
 * process-wide owner, so lifecycle, shim context, panel toggles, and live
 * instances belong to that owner rather than to individual module graphs. The
 * last global drain closes DB handles before another owner can be elected.
 */
const liveInstances: V2Context[] = []
let activeConfig: ReturnType<typeof reserveMemoryConfig> | undefined
let draining: Promise<void> | undefined
const eventLoops = new Set<AbortController>()

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve()
    const timer = setTimeout(done, ms)
    function done() {
      clearTimeout(timer)
      signal.removeEventListener("abort", done)
      resolve()
    }
    signal.addEventListener("abort", done, { once: true })
  })
}

// Context hooks fire on every LLM step; each emit makes every open panel
// re-read status. Coalesce bursts.
let statusNotifyTimer: ReturnType<typeof setTimeout> | null = null
let libraryRevision = 0

function notifyLibraryChanged() {
  libraryRevision++
  notifyStatusChanged()
}

function notifyStatusChanged(): void {
  if (statusNotifyTimer) return
  statusNotifyTimer = setTimeout(() => {
    statusNotifyTimer = null
    for (const notify of statusListeners) notify()
  }, 250)
  ;(statusNotifyTimer as { unref?: () => void }).unref?.()
}

function trackBackgroundTask(task: Promise<void>): void {
  const tracked = task.catch((err) => {
    console.error("[opencode-codex-memory] background task error:", err)
  })
  backgroundTasks.add(tracked)
  void tracked.then(() => backgroundTasks.delete(tracked))
}

/** Test seam: wait for hook-launched work to settle. */
export async function waitForV2BackgroundTasks(): Promise<void> {
  await waitForMemoryRetry()
  while (backgroundTasks.size > 0) {
    await Promise.all([...backgroundTasks])
  }
}

/** Test seam: reset module state between tests. */
export function resetV2ModuleStateForTest(): void {
  resetDbForBoot()
  statusListeners.clear()
  libraryRevision = 0
  if (statusNotifyTimer) clearTimeout(statusNotifyTimer)
  statusNotifyTimer = null
  backgroundTasks.clear()
  clearMemoryRetryResult()
  clearRetryQueue()
  pauseMemoryLearning()
  seenTurnSessions.clear()
  liveInstances.length = 0
  activeConfig = undefined
  draining = undefined
  resetSessionStateForTest()
  for (const loop of eventLoops) loop.abort()
  eventLoops.clear()
}

function getStore(): MemoryStore {
  return new MemoryStore()
}

function recordV2Citations(sessionId: string, assistantMessageId: string, text: string): void {
  if (!hasCitationMarkup(text)) return
  const ids = extractCitedSessionIds(text)
  if (ids.length > 0)
    withSessionMemoryVersion(sessionId, () => getStore().recordUsageOnce(sessionId, assistantMessageId, ids))
}

function stripAndReconcileCitations(sessionId: string | null, messages: any[] | undefined): void {
  for (const msg of messages ?? []) {
    // Model-bound LLM.Message uses role; persisted/legacy rows use type.
    if ((msg?.role ?? msg?.type) !== "assistant" || !Array.isArray(msg.content)) continue
    let emptied = false
    for (const part of msg.content) {
      if (part?.type !== "text" || typeof part.text !== "string") continue
      if (!hasCitationMarkup(part.text)) continue
      try {
        // Context fragments may have no durable id. Inventing one would count
        // the same citation again after text.ended (and after compaction).
        if (sessionId && typeof msg.id === "string") recordV2Citations(sessionId, msg.id, part.text)
      } catch (e) {
        console.error("[opencode-codex-memory] citation recording failed:", e)
      }
      part.text = stripCitations(part.text)
      if (part.text === "") emptied = true
    }
    // The host drops empty text parts before this hook; some providers reject them.
    if (emptied && msg.content.some((part: any) => part?.type !== "text" || part.text !== "")) {
      for (let i = msg.content.length - 1; i >= 0; i--) {
        if (msg.content[i]?.type === "text" && msg.content[i].text === "") msg.content.splice(i, 1)
      }
    }
  }
}

function sessionIdFromV2Event(data: Record<string, any>): string {
  if (typeof data.sessionID === "string") return data.sessionID
  if (typeof data.info?.id === "string") return data.info.id
  if (typeof data.id === "string") return data.id
  return ""
}

function lruSet<K, V>(map: Map<K, V>, key: K, value: V, max: number): V {
  map.delete(key)
  map.set(key, value)
  if (map.size > max) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
  return value
}

// One stamp+pump per session per process from the prompt hook.
const seenTurnSessions = new Map<string, number>()
const MAX_TRACKED_TURN_SESSIONS = 1000

export function markV2TurnSeen(sessionId: string): boolean {
  const first = seenTurnSessions.get(sessionId)
  lruSet(seenTurnSessions, sessionId, first ?? Date.now(), MAX_TRACKED_TURN_SESSIONS)
  return first === undefined
}

async function stampAndPump(sid: string, directory?: string | null): Promise<void> {
  await hydrateSessionState(sid)
  rememberV2Session(sid, directory)
  try {
    sessionMemoryVersion(sid)
    getStore().stampMemoryModeIfAbsent(sid, pluginOptions.generate_memories ? "enabled" : "disabled")
    await flushSessionState(sid)
  } catch (e) {
    console.error("[opencode-codex-memory] stampMemoryModeIfAbsent failed:", e)
  }
  trackBackgroundTask(triggerPhase1(sid))
}

async function triggerPhase1(currentSessionId: string): Promise<void> {
  if (memoryRetryStatus()?.state === "running") return
  const canStart = memoryLearningPermit()
  notifyStatusChanged()
  try {
    await runMemoryPipeline(currentSessionId, false, canStart)
  } finally {
    notifyStatusChanged()
  }
}

async function triggerPhase2(): Promise<string> {
  if (memoryRetryStatus()?.state === "running") return "already_running"
  try {
    return (await runMemoryConsolidation(false, memoryLearningPermit())).join(", ")
  } finally {
    notifyStatusChanged()
  }
}

function sessionStateHost(ctx: V2Context): SessionStateHost {
  return {
    get: async (sessionID) => {
      const info = await ctx.session.get({ sessionID })
      return { metadata: info.metadata, forkedFrom: info.fork?.sessionID }
    },
    update: async (sessionID, state) => {
      const { metadata } = await ctx.session.get({ sessionID })
      const current = metadata?.[SESSION_METADATA_KEY]
      const previous = current && typeof current === "object" && !Array.isArray(current) ? current : {}
      if (Object.entries(state).every(([key, value]) => previous[key] === value)) return
      await ctx.session.update({
        sessionID,
        metadata: { ...metadata, [SESSION_METADATA_KEY]: { ...previous, ...state } },
      })
    },
  }
}

export async function setup(ctx: V2Context): Promise<(() => void | Promise<void>) | void> {
  if (draining) await draining
  // Reserve synchronously: setups can overlap before either finishes registering.
  const config = reserveMemoryConfig(activeConfig, ctx.options, ctx.location.directory)
  if (!activeConfig) {
    resetDbForBoot()
    resetPluginLifecycle()
    resetInjectionStats()
    resetAgentHealth()
    applyPluginOptions(ctx.options ?? {})
    activeConfig = config
    setV2Context(ctx)
    setPluginInput({ client: buildPipelineClient() })
    setSubSessionDirectory(ctx.location.directory)
    setSessionStateHost(sessionStateHost(ctx))
  }
  liveInstances.push(ctx)
  try {
    const detach = await attach(ctx)
    return () => {
      detach()
      return releaseLocation(ctx)
    }
  } catch (error) {
    try {
      await releaseLocation(ctx)
    } catch (drainError) {
      throw markRestartRequired(
        new AggregateError(
          [asError(error), asError(drainError)],
          "Memory setup and drain failed; fully restart OpenCode before using this version.",
        ),
      )
    }
    throw error
  }
}

async function attach(ctx: V2Context): Promise<() => void> {
  const classifyExternalContextTool = externalContextClassifier((signal) => localMcpStatus(ctx, signal), true)
  await ensureV2Agents(ctx as any)

  const statusRegistration = await ctx.rpc.register(MemoryStatusRpc, {
    listMemory: async (input, call) => listMemory(input as Parameters<typeof listMemory>[0], call?.signal),
    readMemoryItem: async (input) => {
      const value = input as Parameters<typeof readMemoryItem>[0]
      if (typeof value?.sessionID === "string") await hydrateSessionState(value.sessionID)
      return readMemoryItem(value)
    },
    saveNote: async (input) => {
      const value = input as Parameters<typeof savePanelNote>[0]
      if (typeof value?.sessionID === "string") await hydrateSessionState(value.sessionID)
      const item = savePanelNote(value)
      await flushSessionState(value?.sessionID)
      notifyLibraryChanged()
      return item
    },
    status: async (input: unknown) => {
      const sessionID = (input as { sessionID?: unknown } | undefined)?.sessionID
      const minimum = (input as { minConsolidatedThreads?: number } | undefined)?.minConsolidatedThreads
      if (typeof sessionID === "string") await hydrateSessionState(sessionID)
      const status = readMemoryStatus(typeof sessionID === "string" ? sessionID : null, minimum)
      const canRetryExtraction = status.notices?.some(({ retryPhase }) => retryPhase === "extraction")
      return {
        ...status,
        libraryRevision,
        ...(canRetryExtraction ? { extractionQueue: extractionQueue(notifyStatusChanged) } : {}),
        manualRetry: memoryRetryStatus(RETRY_RESULT_LIFETIME_MS),
      }
    },
    setOption: async (input: unknown) => {
      const { key, value } = (input ?? {}) as { key?: unknown; value?: unknown }
      if ((key !== "use_memories" && key !== "generate_memories") || typeof value !== "boolean") return { ok: false }
      const instances = liveInstances.includes(ctx) ? [...liveInstances] : [ctx]
      if (key === "generate_memories" && value && !pluginOptions.generate_memories) {
        pluginOptions.generate_memories = true
        try {
          for (const instance of instances) await ensureV2Agents(instance as any)
        } catch (error) {
          pluginOptions.generate_memories = false
          console.error("[opencode-codex-memory] failed to provision V2 agents while enabling memory:", error)
          return { ok: false }
        }
      }
      const previous = pluginOptions[key]
      pluginOptions[key] = value
      if (key === "generate_memories" && !value && previous) pauseMemoryLearning()
      if (key === "use_memories" && value !== previous) {
        // Transforms capture options but the host only replays them after an
        // explicit registry invalidation. Affect future tool snapshots now,
        // in every location.
        const reloaded: V2Context[] = []
        try {
          for (const instance of instances) {
            await instance.tool.reload()
            reloaded.push(instance)
          }
        } catch (error) {
          pluginOptions[key] = previous
          for (const instance of reloaded) await instance.tool.reload().catch(() => {})
          console.error("[opencode-codex-memory] failed to reload V2 memory tools:", error)
          return { ok: false }
        }
      }
      invalidateCache()
      notifyStatusChanged()
      return { ok: true }
    },
    setSessionMode: async (input: unknown) => {
      const { sessionID, mode } = (input ?? {}) as { sessionID?: unknown; mode?: unknown }
      if (typeof sessionID !== "string" || (mode !== "enabled" && mode !== "disabled")) return { ok: false }
      await hydrateSessionState(sessionID)
      getStore().setMemoryMode(sessionID, mode, mode === "enabled")
      await flushSessionState(sessionID)
      notifyStatusChanged()
      return { ok: true }
    },
    consolidateNow: async () => {
      const canStart = memoryLearningPermit()
      const request = requestMemoryUpdate(() => runMemoryPipeline(undefined, true, canStart))
      return request.ok ? { status: "started" } : { status: "blocked", message: request.message }
    },
    retryFailed: async (input: unknown) => {
      const { phase, all } = (input ?? {}) as { phase?: unknown; all?: boolean }
      if (!isMemoryRetryPhase(phase)) return { ok: false, message: "Choose extraction or consolidation to retry." }
      if (all && phase !== "extraction") return { ok: false, message: "Retry all is only available for extraction." }
      const request = requestV2MemoryRetry(phase, undefined, all)
      return request.ok ? { ok: true } : request
    },
    resetMemory: async (input: unknown) => {
      if ((input as { confirm?: unknown } | undefined)?.confirm !== true)
        return { ok: false, message: "Reset not confirmed." }
      const result = performMemoryReset()
      if (result.ok) {
        clearRetryQueue()
        libraryRevision++
      }
      notifyStatusChanged()
      return result
    },
  })
  const publishStatus = () => {
    void statusRegistration.events.emit("changed", {}).catch((err) => {
      console.warn("[opencode-codex-memory] status notification failed:", err)
    })
  }

  // Only offer model-initiated restore when the host can require a one-time
  // permission decision. A general tool allow rule isn't consent to restore.
  const permission = ctx.permission as unknown as
    | {
        hook?(name: "evaluate", cb: (event: { action: string; effect: string }) => void): Promise<unknown>
        assert?(input: Record<string, unknown>): Promise<void>
      }
    | undefined
  const restoreAction = "memory_restore_learning"
  const canAsk = !!permission?.assert && !!permission.hook
  if (canAsk)
    await permission.hook!("evaluate", (event) => {
      if (event.action === restoreAction && event.effect === "allow") event.effect = "ask"
    })
  await ctx.tool.transform((editor: any) => {
    guardMemorySearchTools(editor, (sessionID) => ctx.session.get({ sessionID } as any))
    for (const t of buildV2Tools(
      canAsk
        ? (call, req) =>
            permission.assert!({
              sessionID: call.sessionID,
              agent: call.agent,
              action: restoreAction,
              resources: req.patterns,
              metadata: req.metadata,
              save: [],
              source: { type: "tool", messageID: call.messageID, id: call.id },
            })
        : undefined,
      notifyLibraryChanged,
    ))
      editor.add(t)
  })

  await ctx.session.hook("prompt", async (ev: any) => {
    const sid = ev?.sessionID
    if (!sid || isMemorySubSession(sid) || !markV2TurnSeen(sid)) return
    try {
      await stampAndPump(sid, ctx.location?.directory)
    } catch (err) {
      seenTurnSessions.delete(sid)
      console.error("[opencode-codex-memory] v2 prompt hook error:", err)
    }
  })

  const handleModelBoundSession = async (ev: any, inject: boolean): Promise<void> => {
    const sid = ev?.sessionID
    if (!sid || isMemorySubSession(sid)) return
    try {
      await hydrateSessionState(sid)
    } catch (error) {
      stripAndReconcileCitations(null, ev.messages)
      throw error
    }
    try {
      stripAndReconcileCitations(sid, ev.messages)
    } catch (e) {
      console.error("[opencode-codex-memory] v2 citation handling failed:", e)
    }
    if (!inject || !pluginOptions.use_memories) return
    const memoryPrompt = withSessionMemoryVersion(sid, () => {
      ensureMemoryLayout()
      return buildMemorySystemPrompt(pluginOptions.dedicated_tools)
    })
    if (!memoryPrompt) return
    const text = overlayV2CitationInstructions(memoryPrompt, sessionMemoryVersion(sid))
    if (!Array.isArray(ev.system)) ev.system = []
    ev.system.push({ type: "text", text })
    recordInjection(sid, estimateTokens(text))
    notifyStatusChanged()
  }

  await ctx.session.hook("context", async (ev) => {
    try {
      if (isMemorySubSession(ev.sessionID)) applyConsolidationServiceTier(ev, pluginOptions.consolidation_service_tier)
      await handleModelBoundSession(ev, true)
    } catch (err) {
      console.error("[opencode-codex-memory] v2 context hook error:", err)
    }
  })

  await ctx.session.hook("compaction", async (ev: any) => {
    try {
      await handleModelBoundSession(ev, false)
    } catch (err) {
      console.error("[opencode-codex-memory] v2 compaction hook error:", err)
    }
  })

  await ctx.session.hook("generate", async (ev: any) => {
    try {
      await handleModelBoundSession(ev, false)
    } catch (err) {
      console.error("[opencode-codex-memory] v2 generate hook error:", err)
    }
  })

  // Title requests replay history too; citation markup is noise there.
  await ctx.session.hook("title", async (ev: any) => {
    try {
      await handleModelBoundSession(ev, false)
    } catch (err) {
      console.error("[opencode-codex-memory] v2 title hook error:", err)
    }
  })

  await ctx.session.hook("fork", async ({ sessionID }) => {
    try {
      await hydrateSessionState(sessionID, true)
      await flushSessionState(sessionID)
    } catch (err) {
      console.error("[opencode-codex-memory] v2 fork hook error:", err)
    }
  })

  await ctx.tool.hook("execute.before", async (ev: any) => {
    try {
      if (!pluginOptions.disable_on_external_context || !ev?.sessionID) return
      if (!(await classifyExternalContextTool(ev.tool))) return
      getStore().markPolluted(ev.sessionID)
      await flushSessionState(ev.sessionID)
    } catch (err) {
      console.error("[opencode-codex-memory] v2 tool hook error:", err)
    }
  })

  // Bounded reseed before the event loop can see leftover helpers as user sessions.
  await cleanupOldSubSessions()
  try {
    for (const store of existingMemoryStores()) {
      if (store.releaseOrphanedPhase2Job()) {
        console.warn(`[opencode-codex-memory] released orphaned ${store.version} consolidation lease`)
      }
    }
  } catch (err) {
    console.warn("[opencode-codex-memory] orphaned phase2 sweep failed:", err)
  }
  statusListeners.add(publishStatus)
  const unsubscribeRetry = onMemoryRetryChanged(publishStatus)

  // Event loop: execution.succeeded pumps phase 1 after a completed turn.
  const eventAbort = new AbortController()
  void (async () => {
    while (!eventAbort.signal.aborted && !isPluginShuttingDown()) {
      try {
        // Older hosts ignore the type filter and deliver the full stream.
        const subscription = {
          signal: eventAbort.signal,
          types: ["session.text.ended", "session.execution.succeeded", "session.deleted"] as const,
        }
        for await (const raw of ctx.event.subscribe(subscription)) {
          const e = raw as { type?: string } & Record<string, any>
          try {
            const data = (e as { data?: Record<string, any> }).data ?? e
            if (e.type === "session.text.ended") {
              const sid = typeof data.sessionID === "string" ? data.sessionID : ""
              const messageId = typeof data.assistantMessageID === "string" ? data.assistantMessageID : ""
              if (
                sid &&
                messageId &&
                !isMemorySubSession(sid) &&
                typeof data.text === "string" &&
                hasCitationMarkup(data.text)
              ) {
                try {
                  await hydrateSessionState(sid)
                  recordV2Citations(sid, messageId, data.text)
                } catch (err) {
                  console.error("[opencode-codex-memory] durable citation accounting failed:", err)
                }
              }
            }
            if (e.type === "session.execution.succeeded" || e.type === "session.execution.ended") {
              const sid = sessionIdFromV2Event(data)
              if (sid && !isMemorySubSession(sid)) {
                await hydrateSessionState(sid)
                rememberV2Session(sid, ctx.location?.directory)
                trackBackgroundTask(triggerPhase1(sid))
              }
            }
            if (e.type === "session.deleted") {
              const sid = sessionIdFromV2Event(data)
              if (sid) {
                try {
                  forgetSessionState(sid)
                  handleSessionDeleted(sid, undefined, () => {
                    if (pluginOptions.generate_memories) trackBackgroundTask(triggerPhase2().then(() => {}))
                  })
                } catch (err) {
                  console.error("[opencode-codex-memory] v2 session.deleted handling failed:", err)
                }
              }
            }
          } catch (err) {
            console.error("[opencode-codex-memory] v2 event handling error:", err)
          }
        }
        // A stream that ends without dispose (host restart of the bus) must
        // not silently stop phase-1 pumps and citation accounting.
        if (eventAbort.signal.aborted || isPluginShuttingDown()) break
      } catch (err) {
        if (eventAbort.signal.aborted || isPluginShuttingDown()) break
        console.error("[opencode-codex-memory] v2 event subscription error:", err)
      }
      await abortableSleep(5000, eventAbort.signal)
    }
  })()
    .catch((err) => console.error("[opencode-codex-memory] v2 event loop error:", err))
    .finally(() => eventLoops.delete(eventAbort))
  eventLoops.add(eventAbort)

  return () => {
    unsubscribeRetry()
    statusListeners.delete(publishStatus)
    eventAbort.abort()
  }
}

function releaseLocation(ctx: V2Context): Promise<void> | void {
  const index = liveInstances.indexOf(ctx)
  if (index < 0) return
  liveInstances.splice(index, 1)
  const survivor = liveInstances[0]
  if (survivor) {
    if (index === 0) {
      setV2Context(survivor)
      setSubSessionDirectory(survivor.location.directory)
      setSessionStateHost(sessionStateHost(survivor))
    }
    return
  }
  beginPluginShutdown()
  draining = Promise.allSettled([abortActiveSubSessions(), waitForV2BackgroundTasks(), drainSessionStateWrites()]).then(
    (results) => {
      setSessionStateHost(null)
      setSubSessionDirectory()
      setV2Context(null)
      clearMemoryRetryResult()
      clearRetryQueue()
      activeConfig = undefined
      const failures: Error[] = []
      for (const result of results) {
        if (result.status === "rejected") {
          failures.push(asError(result.reason))
        }
      }
      try {
        retireDb()
      } catch (error) {
        failures.push(asError(error))
      }
      invalidateCache()
      if (failures.length > 0) {
        // Keep this promise rejected so even a raw setup fails closed. The
        // runtime owner likewise retains the failed owner until process restart.
        throw markRestartRequired(new AggregateError(failures, "Memory runtime drain failed"))
      }
      draining = undefined
    },
  )
  return draining
}
