import fs from "fs"
import path from "path"
import { memoryRoot } from "./paths.js"
import {
  hostListSessionsGlobal,
  hostProviderList,
  hostSessionCreate,
  hostSessionDeletionConfirmed,
  hostSessionPrompt,
  hostStructuredOutput,
  hostVcsBranch,
  ignoreLateRejection,
  pluginHttpGet,
  withHostTimeout,
} from "./host-client.js"
import { catalogModel, catalogVariantKeys, nearestReasoningVariant } from "./reasoning-variant.js"
import { truncateToBytes } from "./token.js"
import { isPluginShuttingDown, pluginShutdownSignal } from "./lifecycle.js"
import { modelList, type MemoryVersion } from "./options.js"
import { currentMemoryVersion } from "./memory-version.js"
import { SCAN_LIMIT, STAGE1_LEASE_SECONDS } from "./store.js"
import {
  isProviderCapacityBlocked,
  isProviderCapacityError,
  noteProviderCapacityExhausted,
  ProviderCapacityError,
  providerCapacityMessage,
  type MemoryPhase,
} from "./ratelimit.js"
import { recordDiagnostic } from "./diagnostics.js"

const EXTRACTION_TIMEOUT_MS = (STAGE1_LEASE_SECONDS - 600) * 1000
export const MAX_TRANSCRIPT_BYTES = 600_000
type Transcript = string | ((byteLimit: number) => string)

export interface ExtractionResult {
  raw_memory: string
  rollout_summary: string
  rollout_slug: string | null
}

export type PipelineInput = { client: any; [key: string]: any }

let inputRef: PipelineInput | null = null
let inputGeneration = 0
let subSessionDirectoryOverride: string | null = null

export function setPluginInput(input: PipelineInput): void {
  inputRef = input
  inputGeneration++
  configModels = null
  configModelsInFlight = null
  providerCatalog = null
  providerCatalogInFlight = null
}

export function getPluginInput(): PipelineInput | null {
  return inputRef
}

/**
 * V2 agent definitions are location-scoped. The V2 setup supplies the active
 * location so helper sessions resolve the same agent; V1 leaves this unset
 * and continues using the dedicated memory workspace as its session root.
 */
export function setSubSessionDirectory(directory?: string): void {
  subSessionDirectoryOverride = directory ?? null
}

// Sessions this plugin spawned for extraction/consolidation. The main
// hooks skip these so the plugin never injects memory into (or memorizes) its
// own sub-agents.
const activeSubSessions = new Set<string>()
const SUBSESSION_METADATA_KEY = "opencode-codex-memory"
const SUBSESSION_LIST_TIMEOUT_MS = 5_000
const SUBSESSION_ABORT_TIMEOUT_MS = 1_000
const SUBSESSION_CONFIRM_TIMEOUT_MS = 1_000
const SUBSESSION_DELETE_TIMEOUT_MS = 10_000
const SUBSESSION_CREATE_TIMEOUT_MS = 10_000
const CONFIG_GET_TIMEOUT_MS = 5_000
const PROVIDER_LIST_TIMEOUT_MS = 5_000
const SUBSESSION_DELETE_CONCURRENCY = 8
const SUBSESSION_DELETE_BATCH_TIMEOUT_MS = 30_000
let createTimeoutMs = SUBSESSION_CREATE_TIMEOUT_MS
let configGetTimeoutMs = CONFIG_GET_TIMEOUT_MS
let providerListTimeoutMs = PROVIDER_LIST_TIMEOUT_MS
let staleDeleteBatchTimeoutMs = SUBSESSION_DELETE_BATCH_TIMEOUT_MS

/** Test seam. */
export function setSubSessionCreateTimeoutForTest(ms?: number): void {
  createTimeoutMs = ms ?? SUBSESSION_CREATE_TIMEOUT_MS
}

/** Test seam. */
export function setConfigGetTimeoutForTest(ms?: number): void {
  configGetTimeoutMs = ms ?? CONFIG_GET_TIMEOUT_MS
}

/** Test seam. */
export function setProviderListTimeoutForTest(ms?: number): void {
  providerListTimeoutMs = ms ?? PROVIDER_LIST_TIMEOUT_MS
}

/** Test seam. */
export function setStaleDeleteBatchTimeoutForTest(ms?: number): void {
  staleDeleteBatchTimeoutMs = ms ?? SUBSESSION_DELETE_BATCH_TIMEOUT_MS
}

export function isMemorySubSession(sessionId: string): boolean {
  return activeSubSessions.has(sessionId)
}

/**
 * Host directory for memory sub-sessions. Must exist: OpenCode resolves it in
 * SystemPrompt.environment and fails the turn with UnknownError/ENOENT when
 * missing. V1 uses the memory workspace; V2 supplies the active project
 * location so its location-scoped `memorize` agent is available, with the
 * memory workspace as the safe fallback.
 */
function resolveSubSessionDirectory(): string {
  const configured = subSessionDirectoryOverride
  const root = configured && fs.existsSync(configured) ? configured : memoryRoot()
  fs.mkdirSync(root, { recursive: true })
  return root
}

async function createSession(title: string): Promise<string> {
  const input = getPluginInput()
  if (!input) throw new Error("plugin input not initialized")
  if (isPluginShuttingDown()) throw new SubagentCancelledError()
  const directory = resolveSubSessionDirectory()
  // directory is a query param (not body); without it the client inherits
  // PipelineInput.directory, which may be a deleted project path.
  const controller = new AbortController()
  const res = await withHostTimeout(
    hostSessionCreate(input.client, {
      directory,
      body: {
        title,
        metadata: { [SUBSESSION_METADATA_KEY]: true },
        ...(title === "codex-memory-consolidate"
          ? {
              permission: [
                { permission: "external_directory", pattern: "*", action: "deny" as const },
                { permission: "external_directory", pattern: path.join(memoryRoot(), "*"), action: "allow" as const },
              ],
            }
          : {}),
      },
      signal: controller.signal,
    }),
    createTimeoutMs,
    "session.create",
    controller,
  )
  if (!res.data) throw new Error(`session create failed: ${JSON.stringify(res.error ?? {})}`)
  const body = res.data as { id?: string }
  const id = body.id
  if (!id) throw new Error(`session create returned no id: ${JSON.stringify(body)}`)
  activeSubSessions.add(id)
  return id
}

interface PromptOptions {
  timeoutMs?: number
  system?: string
  model?: string
  signal?: AbortSignal
  // json_schema structured-output request. opencode's PromptInput accepts a
  // `format` field (schema v1/session.ts) but the generated SDK body type omits
  // it, so it is passed through an `as any` cast at the call site.
  format?: Record<string, unknown>
  // Host PromptInput.variant → model reasoningEffort. Prefer Codex low/medium;
  // if that name is missing on the model, pick the nearest listed effort.
  variant?: string
}

/**
 * opencode's config carries the same split codex expresses with provider
 * model preferences: `small_model` for cheap background work (codex:
 * memory_extraction_preferred_model = gpt-6-luna) and `model` for capable
 * work (codex: memory_consolidation_preferred_model = gpt-6.1-terra). Cached per
 * plugin instance — opencode reloads plugins on config change.
 */
let configModels: { model?: string; smallModel?: string } | null = null
let configModelsInFlight: Promise<{ model?: string; smallModel?: string }> | null = null

async function getConfigModels(): Promise<{ model?: string; smallModel?: string }> {
  if (configModels) return configModels
  if (configModelsInFlight) return configModelsInFlight
  const input = getPluginInput()
  if (!input) return {}
  const generation = inputGeneration
  const request = (async (): Promise<{ model?: string; smallModel?: string }> => {
    const controller = new AbortController()
    try {
      const res = (await withHostTimeout(
        input.client.config.get({ signal: controller.signal }),
        configGetTimeoutMs,
        "config.get",
        controller,
      )) as { data?: { model?: string; small_model?: string }; error?: unknown }
      if (res.error || !res.data || generation !== inputGeneration) return {}
      const resolved = { model: res.data.model, smallModel: res.data.small_model }
      configModels = resolved
      return resolved
    } catch {
      // Config endpoint unavailable: leave models unset so the sub-agent runs
      // on the session default. Do not cache failures: the next call can recover.
      return {}
    }
  })()
  configModelsInFlight = request
  try {
    return await request
  } finally {
    if (configModelsInFlight === request) configModelsInFlight = null
  }
}

export async function resolveExtractionModel(configured?: string): Promise<string | undefined> {
  return configured ?? (await getConfigModels()).smallModel
}

export async function resolveConsolidationModel(configured?: string): Promise<string | undefined> {
  return configured ?? (await getConfigModels()).model
}

// extract_model / consolidation model strings are "providerID/modelID".
function parseModelRef(ref: string): { providerID: string; modelID: string } | null {
  const slash = ref.indexOf("/")
  if (slash <= 0 || slash === ref.length - 1) return null
  return { providerID: ref.slice(0, slash), modelID: ref.slice(slash + 1) }
}

const EXTRACT_VARIANT = "low"
const CONSOLIDATE_VARIANT = "medium"

let providerCatalog: { data: unknown } | null = null
let providerCatalogInFlight: Promise<unknown | null> | null = null

async function getProviderCatalog(): Promise<unknown | null> {
  if (providerCatalog) return providerCatalog.data
  if (providerCatalogInFlight) return providerCatalogInFlight
  const input = getPluginInput()
  if (!input) return null
  const generation = inputGeneration
  const request = (async (): Promise<unknown | null> => {
    const controller = new AbortController()
    try {
      const res = await withHostTimeout(
        hostProviderList(input.client, { signal: controller.signal }),
        providerListTimeoutMs,
        "provider.list",
        controller,
      )
      if (res.error || res.data == null || generation !== inputGeneration) return null
      providerCatalog = { data: res.data }
      return res.data
    } catch {
      return null
    }
  })()
  providerCatalogInFlight = request
  try {
    return await request
  } finally {
    if (providerCatalogInFlight === request) providerCatalogInFlight = null
  }
}

async function resolveReasoningVariant(preferred: string, modelRef?: string): Promise<string | undefined> {
  const parsed = modelRef ? parseModelRef(modelRef) : null
  if (!parsed) return preferred
  const catalog = await getProviderCatalog()
  if (catalog == null) return preferred
  const keys = catalogVariantKeys(catalog, parsed.providerID, parsed.modelID)
  if (keys === undefined) return preferred
  return nearestReasoningVariant(preferred, keys)
}

/**
 * Thrown when a sub-agent prompt exceeds its budget. A distinct type (rather
 * than matching on the message text) is what tells the catch below that the
 * run is still executing server-side and must be aborted.
 */
export class SubagentTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`sub-agent prompt timed out after ${timeoutMs}ms`)
    this.name = "SubagentTimeoutError"
  }
}

/** Thrown after an external owner cancels a running sub-agent prompt. */
export class SubagentCancelledError extends Error {
  constructor() {
    super("sub-agent prompt cancelled")
    this.name = "SubagentCancelledError"
  }
}

/**
 * Thrown when a sub-agent session could not be closed. Codex treats a failed
 * consolidation-agent shutdown as "the agent may still be alive", so the caller
 * must keep its job lease instead of completing the job (phase2.rs).
 */
export class SubagentShutdownError extends Error {
  constructor(sessionId: string) {
    super(`failed to close memory sub-session ${sessionId}`)
    this.name = "SubagentShutdownError"
  }
}

async function abortSession(sessionId: string): Promise<void> {
  const input = getPluginInput()
  const session = (
    input?.client as {
      session?: { abort?: (opts: { path: { id: string }; signal?: AbortSignal }) => Promise<unknown> }
    }
  )?.session
  if (typeof session?.abort !== "function") return
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      session.abort({ path: { id: sessionId }, signal: controller.signal }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort()
          reject(new Error(`session.abort timed out after ${SUBSESSION_ABORT_TIMEOUT_MS}ms`))
        }, SUBSESSION_ABORT_TIMEOUT_MS)
      }),
    ])
  } catch {
    // Best-effort: deleteSession is the backup cancel path.
  } finally {
    clearTimeout(timer)
  }
}

/** Runs a sub-agent prompt and returns the raw response data (`{ info, parts }`). */
async function runPrompt(sessionId: string, prompt: string, agent: string, opts: PromptOptions = {}): Promise<any> {
  const timeoutMs = opts.timeoutMs ?? 300_000
  const input = getPluginInput()
  if (!input) throw new Error("plugin input not initialized")
  if (opts.signal?.aborted) {
    await abortSession(sessionId)
    throw new SubagentCancelledError()
  }
  const model = opts.model ? parseModelRef(opts.model) : null
  const promptPromise = hostSessionPrompt(input.client, {
    sessionId,
    signal: opts.signal,
    body: {
      agent,
      ...(opts.system ? { system: opts.system } : {}),
      ...(model ? { model } : {}),
      ...(opts.format ? { format: opts.format } : {}),
      ...(opts.variant ? { variant: opts.variant } : {}),
      parts: [{ type: "text", text: prompt }],
    },
  })
  ignoreLateRejection(promptPromise)
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  try {
    const cancellation = new Promise<never>((_, reject) => {
      if (!opts.signal) return
      // Abort may fire between the pre-check above and this setup (e.g. dispose
      // during hostSessionPrompt construction). Already-aborted signals do not
      // re-emit; observe current state after attaching the listener.
      onAbort = () => reject(new SubagentCancelledError())
      opts.signal.addEventListener("abort", onAbort, { once: true })
      if (opts.signal.aborted) onAbort()
    })
    const res = await Promise.race([
      promptPromise,
      cancellation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new SubagentTimeoutError(timeoutMs)), timeoutMs)
      }),
    ])
    if (!res.data) {
      const message = `prompt failed: ${JSON.stringify(res.error ?? {})}`
      if (isProviderCapacityError(res.error)) throw new ProviderCapacityError(message)
      throw new Error(message)
    }
    const promptError = (
      res.data as {
        info?: {
          error?: {
            name?: string
            data?: { message?: string; statusCode?: number }
          }
        }
      }
    ).info?.error
    if (promptError) {
      const detail = promptError.data?.message
      const status = promptError.data?.statusCode
      const message =
        `sub-agent prompt failed${promptError.name ? ` (${promptError.name})` : ""}` +
        `${detail ? `: ${detail}` : ""}${status !== undefined ? ` (HTTP ${status})` : ""}`
      if (isProviderCapacityError(promptError)) throw new ProviderCapacityError(message, status)
      throw new Error(message)
    }
    return res.data
  } catch (err) {
    // A timeout or owner cancellation can leave the turn running server-side;
    // other failures mean the request already settled. Stop the live run so
    // tokens stop burning — deleteSession in the caller is the backup.
    if (err instanceof SubagentTimeoutError || err instanceof SubagentCancelledError) {
      await abortSession(sessionId)
    }
    throw err
  } finally {
    clearTimeout(timer)
    if (onAbort) opts.signal?.removeEventListener("abort", onAbort)
  }
}

async function promptSession(
  sessionId: string,
  prompt: string,
  agent: string,
  opts: PromptOptions = {},
): Promise<string> {
  return extractAssistantText(await runPrompt(sessionId, prompt, agent, opts))
}

function extractAssistantText(body: any): string {
  if (!body) return ""
  if (typeof body === "string") return body
  if (Array.isArray(body)) return body.map(extractAssistantText).join("\n")
  if (typeof body.text === "string") return body.text
  if (body.parts && Array.isArray(body.parts))
    return body.parts
      .map((p: any) => p?.text ?? "")
      .filter(Boolean)
      .join("\n")
  if (body.messages && Array.isArray(body.messages)) {
    return body.messages
      .filter((m: any) => m?.info?.role === "assistant")
      .flatMap((m: any) => (m.parts ?? []).map((p: any) => p?.text ?? ""))
      .filter(Boolean)
      .join("\n")
  }
  if (body.output && typeof body.output === "string") return body.output
  return JSON.stringify(body)
}

const FALLBACK_DIAGNOSTIC_CHARS = 300

/**
 * Plugin-only (codex takes one model per phase): tries each model of a
 * comma-separated chain in order until one succeeds. Models in quota backoff
 * are skipped, and a quota failure starts that model's backoff. Fallbacks
 * share one deadline. Cancellation, timeout, and a failed helper shutdown end
 * the chain; the last means a writer may still be alive. The thrown error is
 * the first non-quota failure, so the job keeps its quota classification
 * (no retry burned) only when every attempted model ran out of quota.
 */
async function withModelFallback<T>(
  phase: MemoryPhase,
  configured: string | undefined,
  deadline: number,
  signal: AbortSignal | undefined,
  attempt: (model: string | undefined, timeoutMs: number) => Promise<T>,
): Promise<T> {
  const chain: (string | undefined)[] = modelList(configured)
  if (chain.length === 0) chain.push(undefined)
  const available = (model: string | undefined) => !isProviderCapacityBlocked(phase, model)
  const job = phase === "phase1" ? "extraction" : "consolidation"
  let failure: unknown
  let capacityFailure: unknown
  for (let i = 0; i < chain.length; i++) {
    const model = chain[i]
    if (!available(model)) continue
    const remaining = deadline - Date.now()
    if (remaining <= 0 && (failure || capacityFailure)) break
    try {
      return await attempt(model, Math.max(1, remaining))
    } catch (err) {
      if (
        err instanceof SubagentCancelledError ||
        err instanceof SubagentTimeoutError ||
        err instanceof SubagentShutdownError ||
        signal?.aborted ||
        isPluginShuttingDown()
      )
        throw err
      const capacity = isProviderCapacityError(err)
      if (capacity) {
        noteProviderCapacityExhausted(phase, model)
        capacityFailure = err
      } else {
        failure ??= err
      }
      const next = chain.slice(i + 1).find(available)
      if (next) {
        recordDiagnostic(
          "warn",
          phase,
          `${job} model ${model} failed${capacity ? " (quota/rate limit)" : ""}: ` +
            `${providerCapacityMessage(err).slice(0, FALLBACK_DIAGNOSTIC_CHARS)}; falling back to ${next}`,
        )
      }
    }
  }
  throw failure ?? capacityFailure ?? new ProviderCapacityError("provider capacity exhausted")
}

export interface ExtractOptions {
  cwd?: string
  /** Session branch hint. Resolved from the host VCS when omitted on V2. */
  branch?: string
  /** "provider/model", or a comma-separated fallback chain tried in order. */
  model?: string
  /** Override the default 1h extract budget, shared by fallbacks (tests / advanced). */
  timeoutMs?: number
  /**
   * Cancel in-flight extract. Defaults to pluginShutdownSignal() so dispose
   * unblocks phase1 without waiting on the host to reject session.prompt.
   */
  signal?: AbortSignal
}

// JSON Schema for structured stage-1 output. Mirrors the deliverables in
// stage_one_system.md (three required string fields; all-empty = no-op) and is
// opencode's equivalent of codex's output_schema + output_schema_strict.
const EXTRACTION_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    raw_memory: { type: "string" },
    rollout_summary: { type: "string" },
    // codex phase1_output.rs V1: nullable slug (V2 keeps a plain string).
    rollout_slug: { type: ["string", "null"] },
  },
  required: ["raw_memory", "rollout_summary", "rollout_slug"],
} as const

const EXTRACTION_SCHEMA_V2 = {
  type: "object",
  additionalProperties: false,
  properties: {
    rollout_summary: { type: "string" },
    rollout_slug: { type: "string" },
  },
  required: ["rollout_summary", "rollout_slug"],
} as const

/**
 * Returns null when the extractor reported a no-op (nothing worth remembering).
 *
 * Defaults to pluginShutdownSignal so dispose cancels the in-flight prompt
 * race the same way as consolidateViaSubagent (phase-2 scope). dispose still
 * session.aborts the sub-session for host-side cleanup; extractor has no FS
 * write tools (D2) so a lingering server turn cannot dual-write the memory root.
 */
export async function extractViaSubagent(
  sessionId: string,
  transcript: Transcript,
  opts: ExtractOptions = {},
): Promise<ExtractionResult | null> {
  // Bounded by the stage-1 job lease (1h), minus headroom for transcript
  // load, session creation, and model lookups before the prompt starts.
  // Codex has no per-request timeout; a timeout past the lease lets another
  // process reclaim the job and silently drop this paid result.
  const deadline = Date.now() + (opts.timeoutMs ?? EXTRACTION_TIMEOUT_MS)
  const signal = opts.signal ?? pluginShutdownSignal()
  const branch = opts.branch ?? (await hostVcsBranch(getPluginInput()?.client, opts.cwd))
  return withModelFallback("phase1", opts.model, deadline, signal, (model, timeoutMs) =>
    extractOnce(sessionId, transcript, opts.cwd, branch, model, timeoutMs, signal),
  )
}

async function extractOnce(
  sessionId: string,
  transcript: Transcript,
  cwd: string | undefined,
  branch: string | undefined,
  configuredModel: string | undefined,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<ExtractionResult | null> {
  const deadline = Date.now() + timeoutMs
  const agent = "memorize-extract"
  // Fresh helper per attempt: a fallback must not inherit the failed turn.
  const subId = await createSession(`codex-memory-extract-${sessionId}`)
  try {
    const version = currentMemoryVersion()
    // extract_model chain entry > opencode small_model > session default.
    const model = await resolveExtractionModel(configuredModel)
    const system = readTemplate(version === "v2" ? "stage_one_system_v2.md" : "stage_one_system.md")
    const schema = version === "v2" ? EXTRACTION_SCHEMA_V2 : EXTRACTION_SCHEMA
    const ref = model && parseModelRef(model)
    const limit = ref ? catalogModel(await getProviderCatalog(), ref.providerID, ref.modelID)?.limit : undefined
    const windows = [limit?.context, limit?.input].filter(
      (n): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0,
    )
    // 70% of the effective input window (Codex), reserving template/schema
    // bytes plus host framing. Token counts are estimates, not provider billing.
    const overhead =
      Buffer.byteLength(
        system + buildExtractionInput(sessionId, cwd ?? "unknown", branch, "", version) + JSON.stringify(schema),
      ) + 1024
    const budget = windows.length
      ? Math.min(MAX_TRANSCRIPT_BYTES, Math.floor(Math.min(...windows) * 0.7) * 4 - overhead)
      : MAX_TRANSCRIPT_BYTES
    if (budget < 256) throw new Error(`Model ${model} has insufficient input space for the extraction instructions`)
    const content = typeof transcript === "string" ? truncateToBytes(transcript, budget) : transcript(budget)
    const prompt = buildExtractionInput(sessionId, cwd ?? "unknown", branch, content, version)
    // Codex extracts with low reasoning effort; pick the closest host variant.
    const variant = await resolveReasoningVariant(EXTRACT_VARIANT, model)
    const promptOptions: PromptOptions = {
      timeoutMs: Math.max(1, deadline - Date.now()),
      system,
      model,
      signal,
      // opencode enforces json_schema output via a forced StructuredOutput tool
      // call (toolChoice: required) — which is why memorize-extract must allow
      // that one otherwise-denied tool.
      format: { type: "json_schema", schema },
      variant,
    }
    const data = await runPrompt(subId, prompt, agent, promptOptions)
    // The captured JSON lands on AssistantMessage.structured (schema
    // v1/session.ts; absent from the generated SDK type — see host-client.ts).
    // Fall back to text parsing when structured output is unavailable (a host
    // without the feature, or a model that emitted JSON as plain text).
    const structured = hostStructuredOutput(data)
    if (structured) {
      return validateExtraction(structured as Partial<ExtractionResult>, version)
    }
    try {
      return parseExtraction(extractAssistantText(data), version)
    } catch (error) {
      // OpenCode 2's tool-less generator has no JSON schema enforcement or
      // finish reason. Regenerate once without reusing the malformed reply.
      const remaining = deadline - Date.now()
      if (!(error instanceof ExtractionJSONError) || data?.textOnlyExtraction !== true || remaining <= 0) throw error
      recordDiagnostic("info", "phase1", "Invalid extraction JSON; asking the model for a shorter recap.")
      const retry = await runPrompt(subId, prompt, agent, {
        ...promptOptions,
        timeoutMs: remaining,
        system: `${system}\n\nFor this attempt, keep every field brief. Preserve the most useful facts only. Return a complete, valid JSON object. Escape quotes, backslashes, and line breaks inside strings; omit code samples.`,
      })
      return parseExtraction(extractAssistantText(retry), version)
    }
  } finally {
    // Fire-and-forget on purpose (unlike consolidation): stage 1 has no codex
    // agent-shutdown step, and memorize-extract has no write tools, so a
    // lingering extract session cannot touch the memory root.
    void deleteSession(subId).catch(() => {})
  }
}

// codex runs the consolidation agent under a 1h job lease with heartbeats;
// its INIT pass is explicitly allowed to run long ("do not be lazy"). A short
// timeout here would fail the job after the workspace was already synced.
// Fallback models share this budget.
const CONSOLIDATION_TIMEOUT_MS = 3600_000

/** `model`: "provider/model", or a comma-separated fallback chain tried in order. */
export async function consolidateViaSubagent(
  memoryRoot: string,
  diffFileName: string,
  model?: string,
  signal?: AbortSignal,
): Promise<void> {
  const deadline = Date.now() + CONSOLIDATION_TIMEOUT_MS
  return withModelFallback("phase2", model, deadline, signal, (configured, timeoutMs) =>
    consolidateOnce(memoryRoot, diffFileName, configured, timeoutMs, signal),
  )
}

async function consolidateOnce(
  memoryRoot: string,
  diffFileName: string,
  configuredModel: string | undefined,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  const agent = "memorize"
  const subId = await createSession("codex-memory-consolidate")
  let promptError: unknown
  let promptFailed = false
  try {
    const prompt = buildConsolidationPrompt(memoryRoot, diffFileName)
    // consolidation_model chain entry > opencode model (main) > session default.
    const resolved = await resolveConsolidationModel(configuredModel)
    await promptSession(subId, prompt, agent, {
      model: resolved,
      timeoutMs,
      signal,
      // Codex consolidation ReasoningEffort::Medium. Nearest listed effort if missing.
      variant: await resolveReasoningVariant(CONSOLIDATE_VARIANT, resolved),
    })
  } catch (err) {
    promptError = err
    promptFailed = true
  }
  // codex phase2.rs awaits the consolidation agent's shutdown BEFORE artifacts
  // are validated and the job is finished, and a failed shutdown outranks the
  // run result: the caller must keep its lease rather than release it to a
  // worker that could race a consolidator which is still alive. The
  // consolidation agent holds write access to the memory root, so this is the
  // difference between one writer and two.
  if (!(await deleteSession(subId))) throw new SubagentShutdownError(subId)
  if (promptFailed) throw promptError
}

// Must exceed the longest legitimate sub-session lifetime (consolidation may
// run up to CONSOLIDATION_TIMEOUT_MS = 60min), or a second opencode instance /
// plugin reload would delete a working sub-session mid-run.
export async function cleanupOldSubSessions(maxAgeMinutes = 90, timeoutMs = SUBSESSION_LIST_TIMEOUT_MS): Promise<void> {
  const input = getPluginInput()
  if (!input) return
  if (!pluginHttpGet(input.client)) return
  const controller = new AbortController()
  const staleSessionIds: string[] = []
  try {
    const cutoff = Date.now() - maxAgeMinutes * 60 * 1000
    const deadline = Date.now() + timeoutMs
    const seen = new Set<string>()
    let cursor: number | undefined
    let pageLimit = SCAN_LIMIT
    while (true) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) return
      const res = await withHostTimeout(
        hostListSessionsGlobal(input.client, {
          limit: pageLimit,
          cursor,
          search: "codex-memory-",
          signal: controller.signal,
        }),
        remaining,
        "experimental.session.list",
        controller,
      )
      if (res.error || !Array.isArray(res.data)) return
      const list = res.data as Array<{
        id: string
        title?: string
        metadata?: Record<string, unknown>
        time?: { created?: number; updated?: number }
      }>
      let newSessionCount = 0
      for (const s of list) {
        if (!s.id || seen.has(s.id)) continue
        seen.add(s.id)
        newSessionCount++
        const pluginTitle = isPluginSubSessionTitle(s.title)
        const owned = s.metadata?.[SUBSESSION_METADATA_KEY] === true && pluginTitle
        const legacy = s.metadata?.[SUBSESSION_METADATA_KEY] !== true && pluginTitle
        if (!owned && !legacy) continue
        // Durable ownership requires marker + generated title; a legacy title
        // alone can reseed the skip set but never authorizes deletion.
        activeSubSessions.add(s.id)
        if (!owned) continue
        const created = s.time?.created ?? 0
        if (created && created < cutoff) {
          staleSessionIds.push(s.id)
        }
      }
      if (list.length < pageLimit) return
      const updates = list
        .map((s) => s.time?.updated)
        .filter((updated): updated is number => typeof updated === "number" && Number.isFinite(updated) && updated >= 0)
      if (updates.length === 0) return
      // listGlobal uses `updated < cursor`. Add one millisecond so sessions
      // tied at the page boundary remain visible, then dedupe repeated rows.
      const nextCursor = updates.reduce((min, updated) => Math.min(min, updated), Infinity) + 1
      if (cursor !== undefined && (nextCursor >= cursor || newSessionCount === 0)) {
        // A full page can consist entirely of the same timestamp. Increase the
        // page size until unseen tied rows appear or the overall deadline wins.
        pageLimit += SCAN_LIMIT
        continue
      }
      cursor = nextCursor
      pageLimit = SCAN_LIMIT
    }
  } catch {
    // best effort only
  } finally {
    void deleteStaleSubSessions(staleSessionIds, input, staleDeleteBatchTimeoutMs)
  }
}

async function deleteStaleSubSessions(sessionIds: string[], input: PipelineInput, timeoutMs: number): Promise<void> {
  let cursor = 0
  const deadline = Date.now() + timeoutMs
  const workers = Array.from({ length: Math.min(SUBSESSION_DELETE_CONCURRENCY, sessionIds.length) }, async () => {
    while (cursor < sessionIds.length && Date.now() < deadline && !isPluginShuttingDown()) {
      const id = sessionIds[cursor++]
      try {
        await deleteSession(id, input, Math.max(1, Math.min(SUBSESSION_DELETE_TIMEOUT_MS, deadline - Date.now())))
      } catch {
        // deleteSession is best-effort; one unexpected failure must not stop
        // the remaining stale-helper cleanup.
      }
    }
  })
  await Promise.all(workers)
}

function isPluginSubSessionTitle(title: string | undefined): boolean {
  return title === "codex-memory-consolidate" || /^codex-memory-extract-ses_[A-Za-z0-9]+$/.test(title ?? "")
}

/**
 * Closes a sub-session. Returns true when the delete call itself succeeded —
 * the port's equivalent of codex's `shutdown_consolidation_agent` returning Ok
 * (runtime.rs). A false return means the sub-agent may still be running.
 *
 * The 404 confirmation below is a separate, stricter question (is the session
 * really gone?) and only governs ownership tracking, never the shutdown result:
 * hosts without `session.get` would otherwise never report a clean shutdown.
 */
async function deleteSession(
  id: string,
  input: PipelineInput | null = getPluginInput(),
  timeoutMs = SUBSESSION_DELETE_TIMEOUT_MS,
): Promise<boolean> {
  if (!input) return false
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const deletePromise = input.client.session.delete({ path: { id }, signal: controller.signal })
    ignoreLateRejection(deletePromise)
    const res = await Promise.race([
      deletePromise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort()
          reject(new Error(`session.delete timed out after ${timeoutMs}ms`))
        }, timeoutMs)
        timer.unref?.()
      }),
    ])
    if (res.error) {
      console.warn(`[opencode-codex-memory] failed to delete sub-session ${id}: ${JSON.stringify(res.error)}`)
      return false
    }
    // OpenCode's Session.remove logs and swallows some internal failures while
    // the HTTP route still returns success. Only a confirmed 404 proves the
    // session is gone; otherwise retain ownership so hooks keep skipping it.
    // codex runtime.rs drops the thread from its manager the same way: only
    // after shutdown succeeded. Hosts without session.get cannot confirm;
    // the successful delete is all the evidence there is.
    const canConfirm = typeof (input.client.session as { get?: unknown } | undefined)?.get === "function"
    if (!canConfirm || (await hostSessionDeletionConfirmed(input.client, id, SUBSESSION_CONFIRM_TIMEOUT_MS))) {
      activeSubSessions.delete(id)
    }
    return true
  } catch (err) {
    console.warn(`[opencode-codex-memory] error deleting sub-session ${id}:`, err)
    return false
  } finally {
    clearTimeout(timer)
  }
}

/** Best-effort abort of every memory sub-session (plugin dispose / reload). */
export async function abortActiveSubSessions(): Promise<void> {
  const ids = [...activeSubSessions]
  await Promise.all(ids.map((id) => abortSession(id)))
}

// Substitute with a function so `$&`/`$'` sequences in the value are not
// expanded as String.replace replacement patterns.
export function fillTemplate(tmpl: string, vars: Record<string, string>): string {
  let out = tmpl
  for (const [key, value] of Object.entries(vars)) {
    out = out.replaceAll(`{{ ${key} }}`, () => value)
  }
  return out
}

function buildExtractionInput(
  sessionId: string,
  cwd: string,
  branch: string | undefined,
  transcript: string,
  version: MemoryVersion,
): string {
  if (version === "v2") {
    return fillTemplate(readTemplate("stage_one_input_v2.md"), {
      session_id: sessionId,
      session_cwd: cwd,
      session_git_branch: branch ?? "unknown",
      transcript,
    })
  }
  return fillTemplate(readTemplate("stage_one_input.md"), {
    session_id: sessionId,
    session_cwd: cwd,
    transcript,
  })
}

// codex lib.rs prompt_blocks: rendered into consolidation.md's
// {{ memory_extensions_* }} placeholders when <memory_root>/extensions exists
// (prompts.rs build_consolidation_prompt), empty strings otherwise.
const EXTENSIONS_FOLDER_STRUCTURE = `
Memory extensions (under {{ memory_extensions_root }}/):

- <extension_name>/instructions.md
  - Source-specific guidance for interpreting additional memory signals. If an
    extension folder exists, you must read its instructions.md to determine how to use this memory
    source.

If the user has any memory extensions, you MUST read the instructions for each extension to
determine how to use the memory source. If the workspace diff shows deleted extension resource files,
remove stale memories derived only from those resources. If it has no extension folders, continue
with the standard memory inputs only.
`

const EXTENSIONS_PRIMARY_INPUTS = `
Optional source-specific inputs:
Under \`{{ memory_extensions_root }}/\`:

- \`<extension_name>/instructions.md\`
  - If extension folders exist, read each instructions.md first and follow it when interpreting
    that extension's memory source.

If the workspace diff shows deleted memory extension resources, use that extension-specific deletion
signal to remove stale memories derived only from those resources.
`

export function buildConsolidationPrompt(memoryRoot: string, diffFileName: string): string {
  const extensionsRoot = path.join(memoryRoot, "extensions")
  let extensionsExist = false
  try {
    extensionsExist = fs.statSync(extensionsRoot).isDirectory()
  } catch {}
  const blockVars = { memory_extensions_root: extensionsRoot }
  const template = currentMemoryVersion() === "v2" ? "consolidation_v2.md" : "consolidation.md"
  return fillTemplate(readTemplate(template), {
    memory_root: memoryRoot,
    phase2_workspace_diff_file: diffFileName,
    memory_extensions_folder_structure: extensionsExist ? fillTemplate(EXTENSIONS_FOLDER_STRUCTURE, blockVars) : "",
    memory_extensions_primary_inputs: extensionsExist ? fillTemplate(EXTENSIONS_PRIMARY_INPUTS, blockVars) : "",
  })
}

function readTemplate(name: string): string {
  return fs.readFileSync(path.join(import.meta.dirname, "templates", name), "utf8")
}

/**
 * Validates a parsed stage-1 object into an ExtractionResult, or null for the
 * all-empty no-op. Shared by the structured-output path (AssistantMessage.
 * structured) and the text parser below.
 */
export function validateExtraction(
  obj: Partial<ExtractionResult>,
  version: MemoryVersion = currentMemoryVersion(),
): ExtractionResult | null {
  if (typeof obj.rollout_summary !== "string") {
    throw new Error("extraction response missing required fields")
  }
  if (version === "v2") {
    if (!obj.rollout_summary.trim()) return null
    return {
      raw_memory: "",
      rollout_summary: obj.rollout_summary,
      rollout_slug: typeof obj.rollout_slug === "string" && obj.rollout_slug.trim() ? obj.rollout_slug : null,
    }
  }
  if (typeof obj.raw_memory !== "string") {
    throw new Error("extraction response missing required fields")
  }
  // codex phase1: either field empty → SucceededNoOutput (not a partial upsert).
  if (!obj.raw_memory.trim() || !obj.rollout_summary.trim()) {
    return null
  }
  // Guard against the model echoing the format skeleton from the system prompt.
  const templateArtifacts = [
    "<success|partial|fail|uncertain>",
    "<primary task signature>",
    "<short quote or near-verbatim request>",
  ]
  if (templateArtifacts.some((a) => obj.raw_memory!.includes(a))) {
    throw new Error("extraction returned template placeholder text instead of actual content")
  }
  return {
    raw_memory: obj.raw_memory,
    rollout_summary: obj.rollout_summary,
    rollout_slug: typeof obj.rollout_slug === "string" && obj.rollout_slug.trim() ? obj.rollout_slug : null,
  }
}

class ExtractionJSONError extends Error {}

function parseJSONObject(text: string): Partial<ExtractionResult> | undefined {
  try {
    return JSON.parse(text) as Partial<ExtractionResult>
  } catch {
    return undefined
  }
}

/**
 * Parses one recap from assistant text when structured output is unavailable.
 * Only repair a missing final brace after all of the schema's fields arrived.
 */
export function parseExtraction(raw: string, version: MemoryVersion = currentMemoryVersion()): ExtractionResult | null {
  const hasRecapFields = (object: Partial<ExtractionResult>) =>
    typeof object.rollout_summary === "string" && (version === "v2" || typeof object.raw_memory === "string")
  let depth = 0
  let inString = false
  let escaped = false
  let start = -1
  let payload: Partial<ExtractionResult> | undefined
  let parsedObject = false
  for (let index = 0; index < raw.length; index++) {
    const char = raw[index]
    if (inString) {
      if (escaped) escaped = false
      else if (char === "\\") escaped = true
      else if (char === '"') inString = false
    } else if (char === "{") {
      if (depth++ === 0) start = index
    } else if (depth > 0 && char === '"') {
      inString = true
    } else if (depth > 0 && char === "}" && --depth === 0) {
      const object = parseJSONObject(raw.slice(start, index + 1))
      if (!object) continue
      parsedObject = true
      if (!hasRecapFields(object)) continue
      if (payload) throw new ExtractionJSONError("extraction response contained multiple recap objects")
      payload = object
    }
  }
  if (depth > 0) {
    if (depth === 1 && !inString && !payload) {
      const unclosed = raw
        .slice(start)
        .trimEnd()
        .replace(/\r?\n[ \t]*```$/, "")
        .trimEnd()
      const repaired = parseJSONObject(`${unclosed}}`)
      const slug = repaired?.rollout_slug
      if (repaired && hasRecapFields(repaired) && (typeof slug === "string" || (version === "v1" && slug === null)))
        return validateExtraction(repaired, version)
    }
    throw new ExtractionJSONError("extraction response contained incomplete JSON")
  }
  if (payload) return validateExtraction(payload, version)
  if (parsedObject) throw new ExtractionJSONError("extraction response missing required fields")
  throw new ExtractionJSONError(
    start === -1 ? "extraction response contained no JSON object" : "extraction response contained malformed JSON",
  )
}
