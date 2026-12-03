/**
 * Shared XDG sandbox + opencode serve helpers for live integration tests.
 * Never touches the real ~/.local/share/opencode or ~/.config/opencode trees.
 */
import { spawn, spawnSync, type ChildProcess } from "child_process"
import fs from "fs"
import net from "net"
import os from "os"
import path from "path"
import { pathToFileURL } from "url"
import { Database, type SQLQueryBindings } from "bun:sqlite"

export const MARKER = "INTEGRATION-TEST-MARKER-42"
export const MARKER_LINE = `${MARKER}: user loves pineapple on pizza`

export type HostModels = { model?: string; smallModel?: string }

export type Sandbox = {
  root: string
  dataHome: string
  configHome: string
  cacheHome: string
  stateHome: string
  project: string
  /** XDG_DATA_HOME/opencode — also OPENCODE_CODEX_MEMORY_TEST_ROOT */
  opencodeData: string
  memories: string
  memoryVersion: "v1" | "v2"
  password: string
  pluginFileUrl: string
  env: NodeJS.ProcessEnv
  keep: boolean
  cleanup: () => void
}

export type ServeHandle = {
  baseUrl: string
  port: number
  stop: () => Promise<void>
  logPath: string
  /** OpenCode 2.x HTTP API (`/api/session`, prompt+wait). */
  v2: boolean
}

export function repoRoot(): string {
  return path.resolve(import.meta.dirname, "../..")
}

export function whichOpencode(): string {
  const fromEnv = process.env.OPENCODE_BIN?.trim()
  if (fromEnv) return fromEnv
  const result = Bun.spawnSync(["which", "opencode"], { stdout: "pipe", stderr: "pipe" })
  const p = result.stdout.toString().trim()
  if (result.exitCode !== 0 || !p) {
    throw new Error("opencode not found in PATH (set OPENCODE_BIN to override)")
  }
  return p
}

export function opencodeVersion(bin = whichOpencode()): string {
  const result = Bun.spawnSync([bin, "--version"], { stdout: "pipe", stderr: "pipe" })
  const text = (result.stdout.toString() + result.stderr.toString()).trim()
  const m = text.match(/(\d+\.\d+\.\d+)/)
  if (!m) throw new Error(`could not parse opencode version from: ${text}`)
  return m[1]!
}

export function parseSemver(v: string): [number, number, number] {
  const m = v.trim().match(/^(\d+)\.(\d+)\.(\d+)/)
  if (!m) throw new Error(`invalid semver: ${v}`)
  return [Number(m[1]), Number(m[2]), Number(m[3])]
}

export function semverGte(a: string, b: string): boolean {
  const aa = parseSemver(a)
  const bb = parseSemver(b)
  for (let i = 0; i < 3; i++) {
    if (aa[i]! > bb[i]!) return true
    if (aa[i]! < bb[i]!) return false
  }
  return true
}

const LIVE_ENV_HELP =
  "copy .env.example to .env and set OPENCODE_LIVE_API_KEY, OPENCODE_LIVE_BASE_URL, OPENCODE_LIVE_MODEL. Live tests never read the host OpenCode DB or auth.json. No API key? Use the local proxy in LLM Subscription Usage: https://github.com/moritzfl/openai-usage-quota-intellij"

export type LiveEnv = {
  apiKey: string
  baseUrl: string
  /** OpenCode model ref, always `live/<id>`. */
  model: string
  smallModel: string
  modelId: string
  smallModelId: string
}

export function liveModelId(raw: string): string {
  const t = raw.trim()
  const slash = t.lastIndexOf("/")
  return slash >= 0 ? t.slice(slash + 1) : t
}

export function resolveLiveEnv(): LiveEnv | null {
  const apiKey = process.env.OPENCODE_LIVE_API_KEY?.trim()
  const baseUrl = process.env.OPENCODE_LIVE_BASE_URL?.trim()
  const rawModel = process.env.OPENCODE_LIVE_MODEL?.trim()
  if (!apiKey || !baseUrl || !rawModel) return null
  const modelId = liveModelId(rawModel)
  if (!modelId) return null
  const rawSmall = process.env.OPENCODE_LIVE_SMALL_MODEL?.trim()
  const smallModelId = rawSmall ? liveModelId(rawSmall) : modelId
  return {
    apiKey,
    baseUrl: baseUrl.replace(/\/+$/, ""),
    modelId,
    smallModelId,
    model: `live/${modelId}`,
    smallModel: `live/${smallModelId}`,
  }
}

function liveModels(live: LiveEnv, v2: boolean): Record<string, unknown> {
  const entry = (id: string) => (v2 ? { name: id, modelID: id } : { name: id })
  const models: Record<string, unknown> = { [live.modelId]: entry(live.modelId) }
  if (live.smallModelId !== live.modelId) models[live.smallModelId] = entry(live.smallModelId)
  return models
}

/** OpenCode 2 `providers` block. API key stays in env, never in the config file. */
export function liveProviderConfig(live: LiveEnv): Record<string, unknown> {
  return {
    live: {
      name: "Live",
      env: ["OPENCODE_LIVE_API_KEY"],
      package: "@opencode/ai/providers/openai-compatible",
      settings: {
        baseURL: live.baseUrl,
        apiKey: "{env:OPENCODE_LIVE_API_KEY}",
      },
      models: liveModels(live, true),
    },
  }
}

/** OpenCode 1.x `provider` block (`npm` + `options`). Key is not inlined. */
export function liveProviderV1Config(live: LiveEnv): Record<string, unknown> {
  return {
    live: {
      npm: "@ai-sdk/openai-compatible",
      name: "Live",
      options: {
        baseURL: live.baseUrl,
        apiKey: "{env:OPENCODE_LIVE_API_KEY}",
      },
      models: liveModels(live, false),
    },
  }
}

export function resolveHostModels(): HostModels {
  const live = resolveLiveEnv()
  if (live) return { model: live.model, smallModel: live.smallModel }
  const model = process.env.OPENCODE_LIVE_MODEL?.trim() || undefined
  const smallModel = process.env.OPENCODE_LIVE_SMALL_MODEL?.trim() || undefined
  return { model, smallModel }
}

export function ensureBuilt(): void {
  const entry = path.join(repoRoot(), "dist", "src", "index.js")
  if (!fs.existsSync(entry)) {
    const r = Bun.spawnSync(["bun", "run", "build"], {
      cwd: repoRoot(),
      stdout: "inherit",
      stderr: "inherit",
    })
    if (r.exitCode !== 0) throw new Error("bun run build failed")
  }
  if (!fs.existsSync(entry)) throw new Error(`build entry missing: ${entry}`)
}

export type CreateSandboxOpts = {
  keep?: boolean
  model?: string
  smallModel?: string
  pluginOptions?: Record<string, unknown>
  memoryVersion?: "v1" | "v2"
  /** Skip writing plugin into config (contract checks that only need bare host). */
  bare?: boolean
}

export function createSandbox(opts: CreateSandboxOpts = {}): Sandbox {
  // Preparing config is filesystem-only. Build at host launch so unit tests
  // and bare sandbox users do not implicitly compile the plugin.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ocm-live-"))
  const dataHome = path.join(root, "data")
  const configHome = path.join(root, "config")
  const cacheHome = path.join(root, "cache")
  const stateHome = path.join(root, "state")
  const project = path.join(root, "project")
  const opencodeData = path.join(dataHome, "opencode")
  const memoryVersion = opts.memoryVersion ?? "v1"
  const memories = path.join(opencodeData, memoryVersion === "v2" ? "memories_v2" : "memories")
  const password = `ocm-${process.pid}-${Date.now().toString(36)}`

  fs.mkdirSync(memories, { recursive: true })
  fs.mkdirSync(path.join(configHome, "opencode"), { recursive: true })
  fs.mkdirSync(cacheHome, { recursive: true })
  fs.mkdirSync(stateHome, { recursive: true })
  fs.mkdirSync(project, { recursive: true })
  fs.writeFileSync(path.join(project, "README.md"), "# live test project\n")

  const live = opts.bare ? undefined : resolveLiveEnv()
  const models = opts.bare
    ? {}
    : {
        model: opts.model ?? live?.model ?? resolveHostModels().model,
        smallModel: opts.smallModel ?? live?.smallModel ?? resolveHostModels().smallModel,
      }

  const pluginOptions = {
    test: true,
    min_rollout_idle_hours: 0.01,
    max_rollouts_per_startup: 8,
    ...(memoryVersion === "v2" ? { version: "v2" } : {}),
    ...(opts.pluginOptions ?? {}),
  }

  const config: Record<string, unknown> = {}
  if (models.model) config.model = models.model
  if (models.smallModel) {
    config.small_model = models.smallModel
    config.agents = { title: { model: models.smallModel } }
  }
  if (live) {
    config.provider = liveProviderV1Config(live)
    config.providers = liveProviderConfig(live)
    // Permission grants belong to the interactive agent only. Global grants
    // can override the memory helpers' deny-first file-tool sandbox on V2.
    config.agent = { build: { permission: { "*": "allow" } } }
  }

  // Both hosts load one explicitly configured package directory. OpenCode
  // 2.0.9 rejects configured files; auto-discovered files load without these
  // options. Keep this outside plugins/ so discovery cannot win the identity.
  const pluginDir = path.join(project, ".opencode", "memory-plugin")
  const pluginFileUrl = pathToFileURL(opts.bare ? repoRoot() : pluginDir).href
  if (!opts.bare) {
    fs.mkdirSync(pluginDir, { recursive: true })
    fs.writeFileSync(
      path.join(pluginDir, "package.json"),
      JSON.stringify({
        name: "ocm-live-plugin",
        type: "module",
        main: "./index.js",
        exports: { ".": "./index.js" },
      }),
    )
    fs.writeFileSync(
      path.join(pluginDir, "index.js"),
      `export { default } from ${JSON.stringify(path.join(repoRoot(), "dist", "src", "index.js"))}\n`,
    )
    config.plugin = [[pluginFileUrl, pluginOptions]]
    config.plugins = [{ package: pluginDir, options: pluginOptions }]
  }
  fs.writeFileSync(path.join(configHome, "opencode", "opencode.json"), JSON.stringify(config, null, 2) + "\n")
  if (live) {
    fs.writeFileSync(
      path.join(opencodeData, "auth.json"),
      `${JSON.stringify({ live: { type: "api", key: live.apiKey } }, null, 2)}\n`,
    )
  }

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    XDG_DATA_HOME: dataHome,
    XDG_CONFIG_HOME: configHome,
    XDG_CACHE_HOME: cacheHome,
    XDG_STATE_HOME: stateHome,
    OPENCODE_CODEX_MEMORY_TEST_ROOT: opencodeData,
    OPENCODE_SERVER_PASSWORD: password,
    OPENCODE_SERVER_USERNAME: "opencode",
    // Drop host instance env that would attach to a foreign server.
    OPENCODE: undefined,
    OPENCODE_PID: undefined,
  }
  // Bun/node keep undefined as string "undefined" if assigned that way — delete.
  delete env.OPENCODE
  delete env.OPENCODE_PID
  delete env.OPENCODE_PRINT_LOGS
  if (opts.bare) for (const key of Object.keys(env)) if (key.startsWith("OPENCODE_LIVE_")) delete env[key]

  const keep = opts.keep === true || process.env.OPENCODE_LIVE_KEEP === "1"
  const cleanup = () => {
    if (sandbox.keep) {
      console.error(`[harness] keeping sandbox: ${root}`)
      return
    }
    try {
      fs.rmSync(root, { recursive: true, force: true })
    } catch {
      // best-effort
    }
  }

  const sandbox: Sandbox = {
    root,
    dataHome,
    configHome,
    cacheHome,
    stateHome,
    project,
    opencodeData,
    memories,
    memoryVersion,
    password,
    pluginFileUrl,
    env,
    keep,
    cleanup,
  }
  return sandbox
}

export function requireAuth(): LiveEnv {
  const live = resolveLiveEnv()
  if (!live) {
    throw new Error(`missing live test credentials — ${LIVE_ENV_HELP}`)
  }
  return live
}

/** Capture injected summaries and successful consolidator tool names in the test sandbox. */
export function captureLiveEvidence(sandbox: Sandbox, entry = path.join(repoRoot(), "dist/src/index.js")) {
  const snapshots = path.join(sandbox.root, "memory-injections.jsonl")
  const tools = path.join(sandbox.root, "consolidation-tools.log")
  fs.writeFileSync(
    path.join(sandbox.project, ".opencode/memory-plugin/index.js"),
    `
import fs from "node:fs"
import plugin from ${JSON.stringify(entry)}
function capture(sessionID, system) {
  if (!sessionID) return
  for (const part of system ?? []) {
    const text = typeof part === "string" ? part : part.text
    if (typeof text !== "string") continue
    const start = "========= MEMORY_SUMMARY BEGINS =========\\n"
    const end = "\\n========= MEMORY_SUMMARY ENDS ========="
    const index = text.indexOf(start)
    if (index < 0) continue
    const after = text.slice(index + start.length)
    const finish = after.indexOf(end)
    if (finish < 0) continue
    fs.appendFileSync(${JSON.stringify(snapshots)}, JSON.stringify({ sessionID, summary: after.slice(0, finish) }) + "\\n")
  }
}
export default {
  ...plugin,
  async server(input, options) {
    const hooks = await plugin.server(input, options)
    const transform = hooks["experimental.chat.system.transform"]
    hooks["experimental.chat.system.transform"] = async (input, output) => {
      await transform(input, output)
      capture(input.sessionID, output.system)
    }
    return hooks
  },
  async setup(ctx) {
    const cleanup = await plugin.setup(ctx)
    if (typeof ctx?.session?.hook === "function" && typeof ctx?.location?.directory === "string") {
      await ctx.session.hook("context", (event) => capture(event.sessionID, event.system))
      // The plugin removes its helper session before marking consolidation done.
      await ctx.tool.hook("execute.after", ({ agent, status, tool }) => {
        if (agent === "memorize" && status === "completed")
          fs.appendFileSync(${JSON.stringify(tools)}, tool + "\\n")
      })
    }
    return cleanup
  },
}
`,
  )
  return {
    injections: (): { sessionID: string; summary: string }[] =>
      fs.existsSync(snapshots)
        ? fs
            .readFileSync(snapshots, "utf8")
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line))
        : [],
    consolidationTools: (): string[] =>
      fs.existsSync(tools) ? fs.readFileSync(tools, "utf8").trimEnd().split("\n") : [],
  }
}

export function requireModels(models: HostModels = resolveHostModels()): {
  model: string
  smallModel: string
} {
  if (!models.model) {
    throw new Error(`no model configured — ${LIVE_ENV_HELP}`)
  }
  return {
    model: models.model,
    smallModel: models.smallModel ?? models.model,
  }
}

export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer()
    s.unref()
    s.on("error", reject)
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address()
      if (!addr || typeof addr === "string") {
        s.close()
        reject(new Error("could not bind ephemeral port"))
        return
      }
      const port = addr.port
      s.close((err) => (err ? reject(err) : resolve(port)))
    })
  })
}

async function fetchJson(
  url: string,
  sandbox: Sandbox,
  timeoutMs = 2000,
  withAuth = true,
): Promise<{ ok: boolean; status: number; json: unknown }> {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), timeoutMs)
  try {
    const res = await fetch(url, {
      headers: withAuth ? basicAuth(sandbox) : undefined,
      signal: ac.signal,
    })
    const text = await res.text()
    let json: unknown = null
    try {
      json = text ? JSON.parse(text) : null
    } catch {
      json = null
    }
    return { ok: res.ok, status: res.status, json }
  } finally {
    clearTimeout(timer)
  }
}

function jsonReady(json: unknown): boolean {
  if (!json || typeof json !== "object") return false
  const rec = json as { healthy?: unknown; version?: unknown; pid?: unknown; paths?: unknown; openapi?: unknown }
  if (rec.healthy === true) return true
  if (typeof rec.version === "string") return true
  if (typeof rec.pid === "number" && typeof rec.version === "string") return true
  if (rec.paths && typeof rec.paths === "object") return true
  return false
}

async function serveIsReady(baseUrl: string, sandbox: Sandbox): Promise<boolean | string> {
  const urls = [`${baseUrl}/openapi.json`, `${baseUrl}/global/health`, `${baseUrl}/api/status`, `${baseUrl}/api/info`]
  let last = "no response"
  for (const withAuth of [false, true]) {
    for (const url of urls) {
      const hit = await fetchJson(url, sandbox, 2000, withAuth).catch(() => null)
      if (hit?.ok && (jsonReady(hit.json) || url.endsWith("/openapi.json"))) return true
      if (hit) last = `${hit.status} ${url.replace(baseUrl, "")} auth=${withAuth}`
    }
  }
  return last
}

async function spawnServe(
  sandbox: Sandbox,
  bin: string,
  port: number,
  logPath: string,
  extraArgs: string[],
): Promise<ChildProcess> {
  const logFd = fs.openSync(logPath, "a")
  const child = spawn(bin, ["serve", "--hostname", "127.0.0.1", "--port", String(port), ...extraArgs], {
    cwd: sandbox.project,
    env: sandbox.env,
    stdio: ["ignore", logFd, logFd],
    detached: false,
  })
  fs.closeSync(logFd)
  return child
}

async function waitServeReady(child: ChildProcess, baseUrl: string, sandbox: Sandbox, logPath: string): Promise<void> {
  const deadline = Date.now() + 60_000
  let lastErr = "not ready"
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`opencode serve exited early (code ${child.exitCode}):\n${tail(logPath, 40)}`)
    }
    try {
      const ready = await serveIsReady(baseUrl, sandbox)
      if (ready === true) return
      lastErr = typeof ready === "string" ? ready : "not ready"
    } catch (e) {
      lastErr = e instanceof Error ? e.message : String(e)
    }
    await sleep(150)
  }
  await stopChild(child)
  throw new Error(`opencode serve health timeout (${lastErr}):\n${tail(logPath, 40)}`)
}

export async function startServe(
  sandbox: Sandbox,
  opts: { port?: number; bin?: string; extraArgs?: string[] } = {},
): Promise<ServeHandle> {
  ensureBuilt()
  const bin = opts.bin ?? whichOpencode()
  const v2 = semverGte(opencodeVersion(bin), "2.0.0")
  const port = opts.port ?? (await freePort())
  const logPath = path.join(sandbox.root, "serve.log")
  const extraArgs = opts.extraArgs ?? []
  const baseUrl = `http://127.0.0.1:${port}`

  const child = await spawnServe(sandbox, bin, port, logPath, extraArgs)
  await waitServeReady(child, baseUrl, sandbox, logPath)

  return {
    baseUrl,
    port,
    logPath,
    v2,
    stop: async () => {
      await stopChild(child)
    },
  }
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return
  child.kill("SIGTERM")
  const deadline = Date.now() + 10_000
  while (child.exitCode === null && Date.now() < deadline) {
    await sleep(50)
  }
  if (child.exitCode === null) {
    try {
      child.kill("SIGKILL")
    } catch {
      // ignore
    }
  }
}

export function basicAuth(sandbox: Sandbox): Record<string, string> {
  const token = Buffer.from(`opencode:${sandbox.password}`).toString("base64")
  return { Authorization: `Basic ${token}` }
}

export type ApiResult = {
  status: number
  json: unknown
  text: string
}

export async function api(
  serve: ServeHandle,
  sandbox: Sandbox,
  method: string,
  apiPath: string,
  body?: unknown,
  query: Record<string, string | undefined> = {},
  signal?: AbortSignal,
): Promise<ApiResult> {
  const url = new URL(apiPath, serve.baseUrl)
  if (!url.searchParams.has("directory")) {
    url.searchParams.set("directory", sandbox.project)
  }
  for (const [k, v] of Object.entries(query)) {
    if (v !== undefined) url.searchParams.set(k, v)
  }
  const res = await fetch(url, {
    method,
    signal,
    headers: {
      ...basicAuth(sandbox),
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  let json: unknown = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    json = null
  }
  return { status: res.status, json, text }
}

function unwrapData(json: unknown): unknown {
  if (json && typeof json === "object" && "data" in json) return (json as { data: unknown }).data
  return json
}

export async function createSession(serve: ServeHandle, sandbox: Sandbox, title: string): Promise<string> {
  const res = serve.v2
    ? await api(serve, sandbox, "POST", "/api/session", {
        title,
        location: { directory: sandbox.project },
      })
    : await api(serve, sandbox, "POST", "/session", { title })
  if (res.status >= 300) throw new Error(`createSession failed: ${res.status} ${res.text}`)
  const data = unwrapData(res.json) as { id?: string } | null
  const id = data?.id ?? (res.json as { id?: string } | null)?.id
  if (!id) throw new Error(`createSession: no id in ${res.text}`)
  return id
}

export async function promptSession(
  serve: ServeHandle,
  sandbox: Sandbox,
  sessionId: string,
  text: string,
  opts: { agent?: string; timeoutMs?: number } = {},
): Promise<string> {
  const timeoutMs = opts.timeoutMs ?? 180_000
  if (serve.v2) return promptSessionV2(serve, sandbox, sessionId, text, timeoutMs, opts.agent)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const url = new URL(`/session/${sessionId}/message`, serve.baseUrl)
    url.searchParams.set("directory", sandbox.project)
    const res = await fetch(url, {
      method: "POST",
      signal: controller.signal,
      headers: {
        ...basicAuth(sandbox),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        ...(opts.agent ? { agent: opts.agent } : {}),
        parts: [{ type: "text", text }],
      }),
    })
    const body = await res.text()
    if (!res.ok) throw new Error(`prompt failed: ${res.status} ${body.slice(0, 500)}`)
    return extractAssistantText(body)
  } catch (e) {
    if (e instanceof Error && (e.name === "AbortError" || e.name === "TimeoutError")) {
      throw new Error(`prompt timed out after ${timeoutMs}ms`)
    }
    throw e
  } finally {
    clearTimeout(timer)
  }
}

async function promptSessionV2(
  serve: ServeHandle,
  sandbox: Sandbox,
  sessionId: string,
  text: string,
  timeoutMs: number,
  agent?: string,
): Promise<string> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const request = (method: string, route: string, body?: unknown, query = {}) =>
      api(serve, sandbox, method, route, body, query, controller.signal)
    if (agent) {
      const switched = await request("POST", `/api/session/${sessionId}/agent`, { agent })
      if (switched.status >= 300) throw new Error(`switchAgent failed: ${switched.status} ${switched.text}`)
    }
    const prompted = await request("POST", `/api/session/${sessionId}/prompt`, { text })
    if (prompted.status >= 300) {
      throw new Error(`prompt failed: ${prompted.status} ${prompted.text.slice(0, 500)}`)
    }
    const promptID = (unwrapData(prompted.json) as { id?: string })?.id
    if (!promptID) throw new Error("prompt response missing message id")
    const waited = await request("POST", `/api/experimental/session/${sessionId}/wait`)
    if (waited.status >= 300) throw new Error(`session.wait failed: ${waited.status} ${waited.text}`)
    const msgs = await request("GET", `/api/session/${sessionId}/message`, undefined, { order: "desc", limit: "100" })
    if (msgs.status >= 300) throw new Error(`message.list failed: ${msgs.status} ${msgs.text}`)
    return completedV2Reply(msgs.json, promptID)
  } catch (e) {
    if (e instanceof Error && (e.name === "AbortError" || e.name === "TimeoutError")) {
      throw new Error(`prompt timed out after ${timeoutMs}ms`)
    }
    throw e
  } finally {
    clearTimeout(timer)
  }
}

/** Newest-first messages after session.wait; never accept a stale or partial reply. */
export function completedV2Reply(json: unknown, promptID: string): string {
  let data: unknown = unwrapData(json)
  if (data && typeof data === "object" && !Array.isArray(data)) {
    const rec = data as { data?: unknown; items?: unknown }
    if (Array.isArray(rec.data)) data = rec.data
    else if (Array.isArray(rec.items)) data = rec.items
  }
  const rows: any[] = Array.isArray(data) ? data : []
  const boundary = rows.findIndex((m) => m.id === promptID && m.type === "user")
  if (boundary < 0) throw new Error(`prompt ${promptID} missing from transcript`)
  const assistant = rows.slice(0, boundary).find((m) => m.type === "assistant")
  if (!assistant) throw new Error(`no assistant reply to ${promptID}`)
  if (assistant.error) throw new Error(`assistant failed: ${JSON.stringify(assistant.error)}`)
  if (!assistant.time?.completed || !assistant.finish || assistant.finish === "tool-calls") {
    throw new Error(`assistant turn incomplete after session.wait (${assistant.finish ?? "no finish"})`)
  }
  return (assistant.content ?? [])
    .filter((p: any) => p.type === "text")
    .map((p: any) => p.text)
    .join("\n")
}

function extractAssistantText(body: string): string {
  try {
    const j = JSON.parse(body) as {
      parts?: Array<{ type?: string; text?: string }>
      info?: { role?: string }
    }
    // POST /message returns { info, parts } for the assistant turn.
    if (Array.isArray(j.parts)) {
      return j.parts
        .filter((p) => p.type === "text" && typeof p.text === "string")
        .map((p) => p.text!)
        .join("\n")
    }
  } catch {
    // fall through
  }
  return body
}

export function runOpencode(
  sandbox: Sandbox,
  args: string[],
  opts: { timeoutMs?: number; cwd?: string } = {},
): { stdout: string; stderr: string; code: number } {
  ensureBuilt()
  const bin = whichOpencode()
  const cwd = opts.cwd ?? sandbox.project
  const result = spawnSync(bin, args, {
    cwd,
    // OpenCode 2 `run` takes its directory from PWD, not the spawn cwd; an
    // inherited PWD would point the session at the caller's checkout.
    env: { ...sandbox.env, PWD: cwd },
    encoding: "utf8",
    timeout: opts.timeoutMs ?? 120_000,
  })
  return {
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    code: result.status ?? 1,
  }
}

export function openSandboxDb(dbPath: string): Database {
  return new Database(dbPath, { readonly: false, create: false, strict: false })
}

export function memoryDbPath(sandbox: Sandbox, version: "v1" | "v2" = sandbox.memoryVersion): string {
  return path.join(sandbox.opencodeData, version === "v2" ? "memory_v2.db" : "memory.db")
}

export function opencodeDbPath(sandbox: Sandbox): string {
  return path.join(sandbox.opencodeData, "opencode.db")
}

export function sqlAll<T extends Record<string, unknown>>(
  dbPath: string,
  query: string,
  params: SQLQueryBindings[] = [],
): T[] {
  if (!fs.existsSync(dbPath)) return []
  const db = new Database(dbPath, { readonly: true, strict: false })
  try {
    return db.prepare(query).all(...params) as T[]
  } finally {
    db.close()
  }
}

export function sqlRun(dbPath: string, query: string, params: SQLQueryBindings[] = []): void {
  const db = new Database(dbPath, { readonly: false, create: false, strict: false })
  try {
    db.run("PRAGMA busy_timeout=5000")
    db.prepare(query).run(...params)
  } finally {
    db.close()
  }
}

/** Backdate top-level work sessions so they clear min_rollout_idle_hours. */
export function backdateSessions(sandbox: Sandbox, hours = 2): number {
  const dbPath = opencodeDbPath(sandbox)
  if (!fs.existsSync(dbPath)) return 0
  const db = new Database(dbPath, { readonly: false, strict: false })
  try {
    db.run("PRAGMA busy_timeout=5000")
    const names = new Set(
      (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((r) => r.name),
    )
    const table = names.has("session") ? "session" : names.has("session_v2") ? "session_v2" : null
    if (!table) return 0
    const cols = new Set((db.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[]).map((r) => r.name))
    const delta = hours * 3600 * 1000
    const sets = ["time_updated = time_updated - ?"]
    const params: SQLQueryBindings[] = [delta]
    if (cols.has("time_idle")) {
      sets.push("time_idle = CASE WHEN time_idle IS NULL THEN NULL ELSE time_idle - ? END")
      params.push(delta)
    }
    const r = db
      .prepare(
        `UPDATE "${table}"
         SET ${sets.join(", ")}
         WHERE parent_id IS NULL
           AND title NOT LIKE 'codex-memory-%'`,
      )
      .run(...params)
    if (names.has("session_message")) {
      const msgCols = new Set(
        (db.prepare(`PRAGMA table_info("session_message")`).all() as { name: string }[]).map((row) => row.name),
      )
      const msgSets = ["time_created = time_created - ?"]
      const msgParams: SQLQueryBindings[] = [delta]
      if (msgCols.has("time_updated")) {
        msgSets.push("time_updated = time_updated - ?")
        msgParams.push(delta)
      }
      db.prepare(`UPDATE session_message SET ${msgSets.join(", ")}`).run(...msgParams)
    }
    return Number(r.changes ?? 0)
  } finally {
    db.close()
  }
}

export function clearPhase2Job(sandbox: Sandbox): void {
  const dbPath = memoryDbPath(sandbox)
  if (!fs.existsSync(dbPath)) return
  sqlRun(
    dbPath,
    `DELETE FROM memory_jobs
     WHERE kind = 'memory_consolidate_global' AND job_key = 'global' AND status != 'running'`,
  )
}

export function writeSummary(sandbox: Sandbox, content: string): void {
  fs.mkdirSync(sandbox.memories, { recursive: true })
  fs.writeFileSync(path.join(sandbox.memories, "memory_summary.md"), content.endsWith("\n") ? content : content + "\n")
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

export async function waitFor(
  label: string,
  fn: () => boolean | Promise<boolean>,
  opts: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<void> {
  const timeoutMs = opts.timeoutMs ?? 300_000
  const intervalMs = opts.intervalMs ?? 2_000
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await fn()) return
    await sleep(intervalMs)
  }
  throw new Error(`timeout waiting for ${label} after ${timeoutMs}ms`)
}

export function tail(file: string, lines = 30): string {
  try {
    const text = fs.readFileSync(file, "utf8")
    return text.split("\n").slice(-lines).join("\n")
  } catch {
    return `(no log at ${file})`
  }
}

export function log(step: string, msg: string): void {
  console.log(`[${step}] ${msg}`)
}

export function fail(step: string, msg: string): never {
  console.error(`[${step}] FAIL — ${msg}`)
  process.exit(1)
}
