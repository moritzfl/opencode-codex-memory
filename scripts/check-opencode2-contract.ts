/**
 * V2 contract check for the opencode2 host adapter (src/v2/*).
 *
 * No LLM, no auth, no Docker. Safe for every PR / pre-release ritual.
 *
 * Checks:
 *   1. OpenCode 2 binary present; version ≥ server/TUI floor
 *      (OPENCODE2_MIN_VERSION, default 2.4.4). GUI discovery is required on
 *      OpenCode 2.6+ (OPENCODE2_GUI_MIN_VERSION, default 2.6.0).
 *   2. Live OpenAPI (/openapi.json via the background service): every
 *      operation the shim + setup depend on is present
 *   3. Built plugin exports the OpenCode 2 plugin shape
 *   4. V2 memorize agent satisfies the deny-first allowlist shape
 *   5. V2 tool registration yields the expected tools (reset stays panel-only)
 *   6. Packed artifact loads in isolated consumers and boots on the real V2 host
 *
 * Exit 0 = aligned. Exit 1 = contract break. Exit 2 = setup error.
 */
import fs from "fs"
import os from "os"
import path from "path"
import { Script } from "node:vm"
import { $ } from "bun"
import {
  api,
  basicAuth,
  createSandbox,
  createSession,
  startServe,
  waitForMemoryPlugin,
  type ServeHandle,
} from "./lib/harness.js"
import { installFilePermissionProbe, probeFilePermissions } from "./lib/v2-file-permission-probe.js"
import { probeV2ModelReadiness } from "./lib/v2-model-readiness-probe.js"
import { parseVersion, versionGte } from "./lib/version.js"

const MIN_VERSION = process.env.OPENCODE2_MIN_VERSION?.trim() || "2.4.4"
const GUI_MIN_VERSION = process.env.OPENCODE2_GUI_MIN_VERSION?.trim() || "2.6.0"

let failed = 0
function log(kind: string, msg: string): void {
  console.log(`[${kind}] ${msg}`)
}
function note(ok: boolean, msg: string): void {
  if (ok) log("ok", msg)
  else {
    console.error(`[fail] ${msg}`)
    failed++
  }
}
function failSetup(msg: string): never {
  console.error(`[setup] ${msg}`)
  process.exit(2)
}

async function runQuiet(command: string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(command, { cwd, env: process.env, stdout: "pipe", stderr: "pipe" })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { code, stdout, stderr }
}

/** Live operation ids for the server/TUI contract; the Psychoscript GUI starts at 2.6.0. */
const REQUIRED_OPS: { name: string; ids: string[] }[] = [
  { name: "session.create", ids: ["session.create", "v2.session.create"] },
  { name: "session.get", ids: ["session.get", "v2.session.get"] },
  { name: "session.prompt", ids: ["session.prompt", "v2.session.prompt"] },
  { name: "session.wait", ids: ["session.wait", "experimental.session.wait", "v2.session.wait"] },
  { name: "session.generate", ids: ["session.generate", "v2.session.generate"] },
  { name: "session.switchAgent", ids: ["session.switchAgent", "v2.session.switchAgent"] },
  { name: "session.switchModel", ids: ["session.switchModel", "v2.session.switchModel"] },
  { name: "session.interrupt", ids: ["session.interrupt", "v2.session.interrupt"] },
  { name: "session.update", ids: ["session.update", "v2.session.update"] },
  { name: "session.fork", ids: ["session.fork", "v2.session.fork"] },
  { name: "session.list", ids: ["session.list", "v2.session.list"] },
  { name: "vcs.get", ids: ["vcs.get", "v2.vcs.get"] },
  { name: "session.remove", ids: ["session.remove", "v2.session.remove"] },
  { name: "session.message.list", ids: ["session.message.list", "v2.message.list", "message.list"] },
  { name: "config.get", ids: ["config.get", "v2.config.get"] },
  { name: "generate.text", ids: ["experimental.generate.text", "generate.text", "v2.generate.text"] },
  { name: "mcp.list", ids: ["mcp.list", "v2.mcp.list"] },
  { name: "agent.get", ids: ["agent.get", "v2.agent.get"] },
  { name: "event.subscribe", ids: ["event.subscribe", "v2.event.subscribe"] },
  { name: "model.list", ids: ["model.list", "v2.model.list"] },
]

async function checkInstalledHost(directory: string, requireGui: boolean): Promise<void> {
  const sandbox = createSandbox({ bare: true, memoryVersion: "v2" })
  let serve: ServeHandle | undefined
  try {
    const configPath = path.join(sandbox.configHome, "opencode/opencode.json")
    fs.writeFileSync(
      configPath,
      JSON.stringify({ plugins: [{ package: directory, options: { generate_memories: false, version: "v2" } }] }),
    )
    serve = await startServe(sandbox, { bin: "opencode2" })
    const id = await createSession(serve, sandbox, "packed-plugin-contract")
    const features = await waitForMemoryPlugin(serve, sandbox)
    note(
      features.server === true && features.tui === true,
      `packed server and TUI entries discovered by OpenCode${requireGui ? "" : ` (GUI requires ${GUI_MIN_VERSION}+)`}`,
    )
    if (requireGui) {
      note(features.gui === true, `packed Psychoscript GUI entry discovered by OpenCode ${GUI_MIN_VERSION}+`)
    }
    const rpc = (method: string, input: unknown) =>
      api(
        serve!,
        sandbox,
        "POST",
        `/api/rpc/opencode-codex-memory/${method}`,
        { input },
        {},
        AbortSignal.timeout(10_000),
      )

    const status = await rpc("status", { sessionID: id })
    const state = (status.json as { output?: { version?: string; activity?: string; memoryRoot?: string } })?.output
    note(
      status.status === 200 &&
        state?.version === "v2" &&
        state.activity === "read_only" &&
        state.memoryRoot === sandbox.memories,
      `packed plugin serves isolated V2 status${status.status === 200 ? "" : `: ${status.text}`}`,
    )
    const initial = await api(serve, sandbox, "GET", `/api/session/${id}`)
    note(!(initial.json as { data?: { metadata?: object } }).data?.metadata, "status does not stamp session routing")

    const saved = await rpc("saveNote", { sessionID: id, expectedVersion: "v2", note: "Packed contract note" })
    note(saved.status === 200, `packed plugin saves into V2${saved.status === 200 ? "" : `: ${saved.text}`}`)
    const mode = await rpc("setSessionMode", { sessionID: id, mode: "disabled" })
    note(
      mode.status === 200 && (mode.json as { output?: { ok?: boolean } }).output?.ok === true,
      "packed plugin sets session learning mode",
    )

    // Forks require history. Native shell output gives the disposable session
    // one durable message without any provider or credentials.
    const shell = await api(serve, sandbox, "POST", `/api/session/${id}/shell`, { command: "echo packed-contract" })
    if (shell.status >= 300) throw new Error(`session history probe failed: ${shell.text}`)
    const fork = await api(serve, sandbox, "POST", `/api/session/${id}/fork`, {})
    const forkID = (fork.json as { data?: { id?: string } }).data?.id
    if (!forkID) throw new Error(`session fork failed: ${fork.text}`)
    const child = await api(serve, sandbox, "GET", `/api/session/${forkID}`)
    const routing = (child.json as { data?: { metadata?: { ocm?: { version?: string; mode?: string } } } }).data
      ?.metadata?.ocm
    note(routing?.version === "v2" && routing.mode === "disabled", "OpenCode fork inherits packed plugin routing")
  } finally {
    await serve?.stop()
    sandbox.cleanup()
  }
}

async function main(): Promise<void> {
  // --- binary ---
  let version = ""
  try {
    version = ((await $`opencode2 --version`.text()).trim().split(/\s+/).pop() ?? "").replace(/^v/, "")
  } catch {
    failSetup("opencode2 binary not found on PATH")
  }
  if (!parseVersion(version)) failSetup(`opencode2 returned an invalid version: ${JSON.stringify(version)}`)
  if (!version.startsWith("2.")) failSetup("V2 contract requires OpenCode 2.x on PATH")
  for (const [name, floor] of [
    ["OPENCODE2_MIN_VERSION", MIN_VERSION],
    ["OPENCODE2_GUI_MIN_VERSION", GUI_MIN_VERSION],
  ] as const) {
    if (!parseVersion(floor))
      failSetup(`${name} must be a version like 2.6.0 or 2.6.0-beta-1; got ${JSON.stringify(floor)}`)
  }
  const requireGui = versionGte(version, GUI_MIN_VERSION)
  log(
    "bin",
    `opencode2 @ ${version} (${requireGui ? "server/TUI + GUI" : `server/TUI; GUI requires ${GUI_MIN_VERSION}+`})`,
  )
  note(versionGte(version, MIN_VERSION), `opencode2 ${version} ≥ ${MIN_VERSION}`)

  // --- OpenAPI from an isolated host, using its own sandbox auth ---
  let doc: { paths?: Record<string, Record<string, { operationId?: string }>> }
  const sandbox = createSandbox({ bare: true })
  installFilePermissionProbe(sandbox)
  let serve: ServeHandle | undefined
  try {
    serve = await startServe(sandbox, { bin: "opencode2" })
    const response = await api(serve, sandbox, "GET", "/openapi.json")
    if (response.status !== 200) throw new Error(`OpenAPI HTTP ${response.status}`)
    doc = response.json as typeof doc
    const { fetchServiceStatus } = (await import(
      path.resolve(import.meta.dirname, "../dist/src/v2/service.js")
    )) as typeof import("../src/v2/service.js")
    const status = await fetchServiceStatus({ url: serve.baseUrl }, basicAuth(sandbox), AbortSignal.timeout(3_000))
    note(status.version === version, `built service discovery recognizes OpenCode ${status.version}`)
    // Verify the create-time sandbox on the real host. Some hosts expose no
    // permission.rules method despite older SDK/docs advertising it.
    // Load the built artifact at runtime; typecheck must also work before build.
    const { consolidationPermissions } = (await import(
      path.resolve(import.meta.dirname, "../dist/src/v2/agents.js")
    )) as typeof import("../src/v2/agents.js")
    for (const version of ["v1", "v2"] as const) {
      const own = path.join(sandbox.opencodeData, version === "v1" ? "memories" : "memories_v2")
      const other = path.join(sandbox.opencodeData, version === "v1" ? "memories_v2" : "memories")
      const created = await api(serve, sandbox, "POST", "/api/session", {
        title: `contract-memory-${version}`,
        location: { directory: sandbox.project },
        permissions: consolidationPermissions(own),
      })
      const id = (created.json as { data?: { id?: string } })?.data?.id
      if (!id) throw new Error(`sandbox session create HTTP ${created.status}`)
      for (const [action, resource, expected] of [
        ["edit", path.join(own, "memory_summary.md"), "allow"],
        ["read", own, "allow"],
        ["glob", "**/*.md", "allow"],
        ["grep", "deployment", "allow"],
        ["edit", path.join(other, "memory_summary.md"), "deny"],
        ["read", path.join(other, "memory_summary.md"), "deny"],
        ["edit", path.join(sandbox.project, "source.ts"), "deny"],
        ["shell", "echo forbidden", "deny"],
      ]) {
        const checked = await api(serve, sandbox, "POST", `/api/session/${id}/permission`, {
          action,
          resources: [resource],
        })
        const effect = (checked.json as { data?: { effect?: string } })?.data?.effect
        note(effect === expected, `${version} helper ${action}: ${expected} ${resource}`)
      }
      // FileAccess.resolve asserts this form when the session directory contains
      // the memory root. Absolute-only grants deny it.
      const parent = path.dirname(own)
      const nested = await api(
        serve,
        sandbox,
        "POST",
        "/api/session",
        {
          title: `contract-memory-nested-${version}`,
          location: { directory: parent },
          permissions: consolidationPermissions(own, parent),
        },
        { directory: parent },
      )
      const nestedId = (nested.json as { data?: { id?: string } })?.data?.id
      if (!nestedId) throw new Error(`nested sandbox session create HTTP ${nested.status}`)
      const relRoot = path.basename(own)
      for (const [action, resource, expected] of [
        ["edit", `${relRoot}/memory_summary.md`, "allow"],
        ["edit", `${relRoot}/rollout_summaries/x.md`, "allow"],
        ["read", relRoot, "allow"],
        ["edit", "README.md", "deny"],
        ["edit", `${path.basename(other)}/memory_summary.md`, "deny"],
      ] as const) {
        const checked = await api(
          serve,
          sandbox,
          "POST",
          `/api/session/${nestedId}/permission`,
          { action, resources: [resource] },
          { directory: parent },
        )
        const effect = (checked.json as { data?: { effect?: string } })?.data?.effect
        note(effect === expected, `${version} nested helper ${action}: ${expected} ${resource}`)
      }
      for (const directory of [parent, own, path.join(own, "rollout_summaries")]) {
        fs.mkdirSync(directory, { recursive: true })
        const created = await api(
          serve,
          sandbox,
          "POST",
          "/api/session",
          {
            title: "native-file-permissions",
            location: { directory },
            permissions: consolidationPermissions(own, directory),
          },
          { directory },
        )
        const sessionID = (created.json as { data?: { id?: string } })?.data?.id
        if (!sessionID) throw new Error(created.text)
        const target = path.join(own, "probe.md")
        const outside = path.join(other, "probe.md")
        fs.mkdirSync(other, { recursive: true })
        fs.writeFileSync(outside, "outside")
        const results = await probeFilePermissions(
          serve,
          sandbox,
          sessionID,
          directory,
          [
            { tool: "write", input: { path: target, content: "inside" } },
            { tool: "read", input: { path: target } },
            { tool: "write", input: { path: outside, content: "forbidden" } },
            { tool: "read", input: { path: outside } },
          ],
          doc.paths?.["/api/session/{sessionID}/command"]?.post?.operationId === "v2.session.command"
            ? "command"
            : "name",
        )
        note(
          results[0]?.ok === true && results[1]?.ok === true,
          `native memory write/read from ${directory}: ${JSON.stringify(results)}`,
        )
        note(
          results[2]?.ok === false && results[3]?.ok === false && fs.readFileSync(outside, "utf8") === "outside",
          "native tools deny sibling memory root",
        )
      }
    }
  } catch (e) {
    throw new Error(`host contract probe failed: ${e instanceof Error ? e.message : String(e)}`)
  } finally {
    await serve?.stop()
    sandbox.cleanup()
  }
  const ops = new Set<string>()
  for (const methods of Object.values(doc.paths ?? {})) {
    for (const spec of Object.values(methods)) {
      if (spec?.operationId) ops.add(spec.operationId)
    }
  }
  note(ops.size > 0, `openapi has ${ops.size} operations`)
  for (const op of REQUIRED_OPS) {
    const found = op.ids.find((id) => ops.has(id))
    note(Boolean(found), `operation ${op.name} present${found && found !== op.name ? ` as ${found}` : ""}`)
  }

  // --- native model startup race ---
  const generationPath = Object.entries(doc.paths ?? {}).find(([, methods]) =>
    REQUIRED_OPS.find((op) => op.name === "generate.text")!.ids.includes(methods.post?.operationId ?? ""),
  )?.[0]
  if (!generationPath) throw new Error("generate.text path missing")
  const readiness = await probeV2ModelReadiness(generationPath)
  note(
    true,
    `model startup: ${readiness.failures} startup retries, exactly ${readiness.inferenceCalls} inference request`,
  )

  // --- built plugin dual export ---
  const root = path.resolve(import.meta.dirname, "..")
  const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ocm-contract2-plugin-"))
  process.env.OPENCODE_CODEX_MEMORY_TEST_ROOT = testRoot
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"))
    const entry = path.resolve(root, pkg.main)
    if (!fs.existsSync(entry)) failSetup(`main entry ${pkg.main} missing — run build first`)
    const mod = await import(entry + `?t=${Date.now()}`)
    note(typeof mod.default?.setup === "function", "default export is the V2 plugin")
    note(mod.default?.server === undefined, "default export has no V1 server()")
    note(mod.default?.id === "opencode-codex-memory", "plugin id unchanged")

    const tuiEntry = path.resolve(root, pkg.exports?.["./tui"]?.import ?? "./dist/src/tui.js")
    if (!fs.existsSync(tuiEntry)) failSetup(`tui entry missing — run build first`)
    const tuimod = await import(tuiEntry + `?t=${Date.now()}`)
    note(typeof tuimod.default?.setup === "function", "./tui entry exports setup()")
    note(tuimod.default?.server === undefined && tuimod.default?.tui === undefined, "./tui entry has no V1 entrypoint")

    const v2entry = path.resolve(root, pkg.exports?.["./v2"]?.import ?? "./dist/src/v2/index.js")
    if (!fs.existsSync(v2entry)) failSetup(`v2 entry missing — run build first`)
    const v2mod = await import(v2entry + `?t=${Date.now()}`)
    note(typeof v2mod.default?.setup === "function", "./v2 entry exports setup()")

    // --- Folder-based Psychoscript GUI ---
    const guiExport = pkg.exports?.["./gui-experimental"]
    note(guiExport === "./dist/gui/plugin.toml", "./gui-experimental points at dist/gui/plugin.toml")
    const guiManifest = path.resolve(root, guiExport ?? "./dist/gui/plugin.toml")
    const guiExists = fs.existsSync(guiManifest)
    note(guiExists, "built GUI manifest exists")
    if (guiExists) {
      const toml = fs.readFileSync(guiManifest, "utf8")
      const guiDir = path.dirname(guiManifest)
      const entry = toml.match(/^entry\s*=\s*"([^"]+)"/m)?.[1] ?? "init.js"
      const capabilities = toml.match(/^capabilities\s*=\s*\[([^\]]*)\]/m)?.[1] ?? ""
      note(
        toml.includes('id = "opencode-codex-memory"') && toml.includes('contract = "1.21"'),
        "GUI manifest id and Psychoscript contract 1.21 match",
      )
      note(
        capabilities
          .split(",")
          .map((value) => value.trim())
          .filter(Boolean)
          .join(",") === '"server-write"',
        "GUI requests only server-write capability",
      )
      const entryPath = path.resolve(guiDir, entry)
      note(entry.endsWith(".js") && fs.existsSync(entryPath), "GUI CommonJS entry exists")
      const files = fs.readdirSync(guiDir).filter((file) => file.endsWith(".js"))
      let valid = files.length > 0
      for (const file of files) {
        const source = fs.readFileSync(path.join(guiDir, file), "utf8")
        if (
          /^\s*(?:import|export)\s/m.test(source) ||
          source.includes("solid-js") ||
          source.includes("@opencode/plugin/gui")
        ) {
          valid = false
        }
        try {
          new Script(source, { filename: file })
        } catch {
          valid = false
        }
      }
      note(valid, "GUI sources are plain CommonJS without Solid/ESM/legacy GUI imports")
      note(!fs.existsSync(path.join(root, "dist", "gui-experimental.cjs")), "legacy Electron GUI bundle is absent")
    }

    // --- V2 agent shape (D2 allowlist, V2 action names) ---
    const agents = (await import(
      path.join(root, "dist", "src", "v2", "agents.js") + `?t=${Date.now()}`
    )) as typeof import("../src/v2/agents.js")
    const def = agents.buildMemorizeAgent()
    note(def.mode === "subagent", "memorize mode is subagent")
    const rules = def.permissions
    note(rules[0]?.action === "*" && rules[0]?.effect === "deny", "wildcard deny is first")
    const allows = new Set(rules.filter((r) => r.effect === "allow").map((r) => r.action))
    const safeAllows = new Set(["read", "edit", "glob", "grep", "external_directory"])
    note(
      [...allows].every((a) => safeAllows.has(a)),
      `allows ⊆ read/edit/glob/grep/external_directory (got ${[...allows].join(",")})`,
    )
    for (const t of ["read", "edit", "glob", "grep"]) note(allows.has(t), `allows ${t}`)

    // --- V2 tool sets ---
    const tools = (await import(
      path.join(root, "dist", "src", "v2", "tools.js") + `?t=${Date.now()}`
    )) as typeof import("../src/v2/tools.js")
    const names = tools
      .buildV2Tools()
      .map((t) => t.name)
      .sort()
    for (const t of [
      "memory_read",
      "memory_search",
      "memory_list",
      "memory_add_note",
      "memory_inspect",
      "memory_mode",
      "memory_retry",
    ]) {
      note(names.includes(t), `v2 tool ${t} registered`)
    }
    // Reset needs user approval, which V2 plugin tools cannot request.
    note(!names.includes("memory_reset"), "v2 memory_reset stays out of model tools (panel only)")

    const memoryRoot = path.join(testRoot, "memories")
    for (const rule of rules.filter((r) => r.effect === "allow" && r.action !== "external_directory")) {
      if (rule.action === "glob" || rule.action === "grep") {
        note(rule.resource === "*", `${rule.action} permits search patterns (executor enforces paths)`)
      } else {
        note(
          [memoryRoot, path.join(memoryRoot, "*")].includes(rule.resource),
          `${rule.action} is scoped to the memory workspace`,
        )
      }
    }

    // Exercise the package as consumers receive it, with declared dependencies.
    const pack = await runQuiet(["npm", "pack", "--ignore-scripts", "--json", "--pack-destination", testRoot], root)
    if (pack.code !== 0) {
      note(false, `npm pack failed: ${pack.stderr.slice(-1000)}`)
    } else {
      let tarball = ""
      try {
        const metadata = JSON.parse(pack.stdout) as Array<{ filename?: string }>
        tarball = path.join(testRoot, metadata[0]?.filename ?? "")
      } catch {
        tarball = ""
      }
      note(Boolean(tarball && fs.existsSync(tarball)), "packed artifact exists")
      if (tarball && fs.existsSync(tarball)) {
        // `--install-strategy=nested` mirrors an isolated plugin cache: a
        // transitive dependency cannot hoist to the root and silently
        // satisfy a missing runtime dependency. The published 0.9.5 loaded
        // here only because @opencode/plugin's own zod hoisted; nested makes
        // that masking impossible.
        // Keep both consumers under the finally-cleaned root, including when
        // spawning npm or a probe throws.
        const v2Install = path.join(testRoot, "v2-consumer")
        fs.mkdirSync(v2Install)
        const v2 = await runQuiet(
          ["npm", "install", "--ignore-scripts", "--no-save", "--install-strategy=nested", tarball],
          v2Install,
        )
        note(v2.code === 0, `packed artifact installs for V2${v2.code === 0 ? "" : `: ${v2.stderr.slice(-1000)}`}`)
        if (v2.code === 0) {
          const loaded = await runQuiet(
            [
              process.execPath,
              "--input-type=module",
              "-e",
              "import('opencode-codex-memory/v2').then((m) => { if (typeof m.default?.setup !== 'function') process.exit(1) })",
            ],
            v2Install,
          )
          note(
            loaded.code === 0,
            `packed V2 artifact loads from its declared dependencies${loaded.code === 0 ? "" : `: ${(loaded.stderr || loaded.stdout).slice(-1000)}`}`,
          )
          if (loaded.code === 0) {
            await checkInstalledHost(path.join(v2Install, "node_modules", "opencode-codex-memory"), requireGui)
          }
        }
        fs.rmSync(v2Install, { recursive: true, force: true })
      }
    }
  } finally {
    fs.rmSync(testRoot, { recursive: true, force: true })
  }

  if (failed > 0) {
    console.error(`contract2: FAIL — ${failed} check(s) broken`)
    process.exit(1)
  }
  console.log("contract2: OK — v2 host surface aligned")
}

await main()
