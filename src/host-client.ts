import { redact } from "./redact.js"

type HostResponse<T = unknown> = { error?: unknown; data?: T }
type SessionRequest = { path: { id: string }; signal?: AbortSignal }
type SessionLookup = HostResponse & { response?: { status?: number } }

/** Transport-independent surface used by the pipeline and its test fixtures. */
export interface HostClient {
  session?: {
    create?(input: {
      query: { directory: string }
      body: SessionCreateBody
      signal?: AbortSignal
    }): Promise<HostResponse<{ id?: string }>>
    prompt?(input: SessionRequest & { body: HostPromptBody }): Promise<HostResponse>
    messages?(input: SessionRequest): Promise<HostResponse>
    get?(input: SessionRequest): Promise<SessionLookup>
    delete?(input: SessionRequest): Promise<HostResponse>
    abort?(input: SessionRequest): Promise<unknown>
  }
  config?: { get(input: { signal?: AbortSignal }): Promise<HostResponse<{ model?: string }>> }
  provider?: { list(input?: { signal?: AbortSignal }): Promise<HostResponse> }
  vcs?: { get(input: { location: { directory: string }; signal?: AbortSignal }): Promise<unknown> }
  _client?: { get: HostHttpGet }
}

export type HostHttpGet = (opts: {
  url: string
  query?: Record<string, unknown>
  signal?: AbortSignal
}) => Promise<{ error?: unknown; data?: unknown }>

/** Hey-api transport on the pipeline client for experimental routes. */
export function pluginHttpGet(client: HostClient | null | undefined): HostHttpGet | null {
  const http = client?._client
  return http?.get.bind(http) ?? null
}

/**
 * Host-wide session list. The SDK injects `directory` from
 * x-opencode-directory on every GET; a truthy value makes the experimental
 * handler filter to that instance's project. Pass `directory:""` so rewrite
 * does not re-inject and the handler sees a falsy value → listGlobal.
 * Used by discovery and helper-session cleanup (memory is global).
 */
export async function hostListSessionsGlobal(
  client: HostClient | null | undefined,
  opts: { limit: number; cursor?: number; search?: string; signal?: AbortSignal },
): Promise<{ error?: unknown; data?: unknown }> {
  const get = pluginHttpGet(client)
  if (!get) throw new Error("plugin HTTP client unavailable")
  return get({
    url: "/experimental/session",
    query: {
      roots: true,
      limit: opts.limit,
      directory: "",
      ...(opts.cursor !== undefined ? { cursor: opts.cursor } : {}),
      ...(opts.search !== undefined ? { search: opts.search } : {}),
    },
    signal: opts.signal,
  })
}

/** Attach a no-op catch so a raced-away promise cannot become unhandled. */
export function ignoreLateRejection(promise: Promise<unknown>): void {
  void promise.catch(() => {})
}

export async function withHostTimeout<T>(
  promise: Promise<T>,
  ms: number,
  label: string,
  abort?: AbortController,
): Promise<T> {
  ignoreLateRejection(promise)
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          abort?.abort()
          reject(new Error(`${label} timed out after ${ms}ms`))
        }, ms)
        timer.unref?.()
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

export interface SessionCreateBody {
  title?: string
  metadata?: Record<string, unknown>
}

/** GET /provider. Pipeline types omit model.variants; parse the payload loosely. */
export async function hostProviderList(
  client: HostClient | null | undefined,
  opts?: { signal?: AbortSignal },
): Promise<{ error?: unknown; data?: unknown }> {
  if (client?.provider) return client.provider.list(opts)
  const get = pluginHttpGet(client)
  if (!get) return { error: { message: "provider.list unavailable" } }
  return get({ url: "/provider", ...(opts?.signal ? { signal: opts.signal } : {}) })
}

export async function hostSessionCreate(
  client: HostClient,
  opts: { directory: string; body: SessionCreateBody; signal?: AbortSignal },
): Promise<{ error?: unknown; data?: { id?: string } }> {
  if (!client.session?.create) throw new Error("session.create unavailable")
  return client.session.create({
    query: { directory: opts.directory },
    body: opts.body,
    signal: opts.signal,
  })
}

export interface HostPromptBody {
  agent: string
  system?: string
  model?: { providerID: string; modelID: string }
  variant?: string
  jsonSchema?: Record<string, unknown>
  parts: { type: "text"; text: string }[]
}

/** session.prompt with the pipeline prompt body. */
export async function hostSessionPrompt(
  client: HostClient,
  opts: { sessionId: string; body: HostPromptBody; signal?: AbortSignal },
): Promise<{ error?: unknown; data?: unknown }> {
  if (!client.session?.prompt) throw new Error("session.prompt unavailable")
  return client.session.prompt({ path: { id: opts.sessionId }, body: opts.body, signal: opts.signal })
}

/** Branch lookup for the pipeline client when the host exposes VCS. */
export async function hostVcsBranch(
  client: HostClient | null | undefined,
  directory: string | null | undefined,
): Promise<string | undefined> {
  if (!client?.vcs || !directory) return undefined
  const controller = new AbortController()
  try {
    const result = (await withHostTimeout(
      client.vcs.get({ location: { directory }, signal: controller.signal }),
      1_000,
      "vcs.get",
      controller,
    )) as { data?: { provider?: string; branch?: { current?: string } } }
    if (result.data?.provider !== "git") return undefined
    const branch = result.data.branch?.current
    if (branch) return redact(branch)
  } catch {
    // Branch metadata is a hint; the extraction prompt already says unknown.
  }
  return undefined
}

/** Coalesce concurrent reads within one location; never reuse a stale MCP catalog. */
export function externalContextClassifier(
  status: (signal: AbortSignal) => Promise<{ data?: unknown; error?: unknown } | null>,
  legacyPrefix = false,
) {
  let inFlight: Promise<string[]> | undefined
  return async (tool: string): Promise<boolean> => {
    if (tool === "websearch" || tool === "webfetch") return true
    if (!inFlight) {
      const controller = new AbortController()
      inFlight = withHostTimeout(status(controller.signal), 1000, "mcp.status", controller)
        .then((result) => {
          if (result?.error || !result?.data || typeof result.data !== "object" || Array.isArray(result.data)) return []
          return Object.entries(result.data)
            .filter(([, server]) => typeof server?.status === "string")
            .map(([name]) => name.replace(/[^a-zA-Z0-9_-]/g, "_"))
        })
        .catch(() => [])
        .finally(() => {
          inFlight = undefined
        })
    }
    return (await inFlight).some(
      (name) => tool.startsWith(`${name}_`) || (legacyPrefix && tool.startsWith(`mcp_${name}_`)),
    )
  }
}

/** session.messages — weakly typed parts; centralize the cast. */
export async function hostSessionMessages(
  client: HostClient | null | undefined,
  sessionId: string,
  signal?: AbortSignal,
): Promise<{ error?: unknown; data?: unknown }> {
  if (!client || typeof client.session?.messages !== "function") {
    throw new Error("plugin client unavailable; cannot load transcript")
  }
  return client.session.messages({ path: { id: sessionId }, signal })
}

export function hostPartType(part: unknown): string {
  return typeof (part as { type?: unknown })?.type === "string" ? (part as { type: string }).type : "unknown"
}

export type SessionLiveness = "live" | "gone" | "unknown"

function isNotFoundStatus(res: { response?: { status?: number }; error?: unknown } | null | undefined): boolean {
  if (res?.response?.status === 404) return true
  const err = res?.error
  if (err && typeof err === "object") {
    const rec = err as { status?: unknown; name?: unknown }
    if (rec.status === 404) return true
    if (typeof rec.name === "string" && rec.name.toLowerCase().includes("notfound")) return true
  }
  return false
}

const SESSION_LIVE_TIMEOUT_MS = 1_000

/** Codex re-checks the live threads table; 404 = gone, anything else stays. */
export async function hostSessionLiveness(
  client: HostClient | null | undefined,
  id: string,
  timeoutMs = SESSION_LIVE_TIMEOUT_MS,
): Promise<SessionLiveness> {
  const session = client?.session
  if (typeof session?.get !== "function") return "unknown"
  const controller = new AbortController()
  try {
    const res = await withHostTimeout(
      session.get({ path: { id }, signal: controller.signal }),
      timeoutMs,
      "session.get",
      controller,
    )
    if (isNotFoundStatus(res)) return "gone"
    if (res?.error) return "unknown"
    return "live"
  } catch {
    return "unknown"
  }
}

export async function hostSessionDeletionConfirmed(
  client: HostClient,
  id: string,
  timeoutMs: number,
): Promise<boolean> {
  const session = client.session
  if (typeof session?.get !== "function") return false
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const res = await Promise.race([
      session.get({ path: { id }, signal: controller.signal }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort()
          reject(new Error(`session.get timed out after ${timeoutMs}ms`))
        }, timeoutMs)
      }),
    ])
    return res?.response?.status === 404
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}
