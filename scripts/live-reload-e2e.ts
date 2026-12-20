import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import {
  api,
  createSandbox,
  repoRoot,
  sleep,
  startServe,
  waitFor,
  type Sandbox,
  type ServeHandle,
} from "./lib/harness.js"

const pluginRoot = path.resolve(process.env.OCM_E2E_PLUGIN_ROOT ?? repoRoot())
const pluginEntry = path.join(pluginRoot, "dist", "src", "index.js")
const ownerEntry = path.join(pluginRoot, "dist", "src", "v2", "runtime-owner.js")
const reloadCount = Number(process.env.OCM_E2E_RELOADS ?? 5)
assert.ok(Number.isInteger(reloadCount) && reloadCount >= 1 && reloadCount <= 50, "OCM_E2E_RELOADS must be 1..50")

function locationQuery(directory: string): Record<string, string> {
  return { directory, "location[directory]": directory }
}

async function rpc(
  serve: ServeHandle,
  sandbox: Sandbox,
  directory: string,
  id: string,
  method: string,
  input: unknown = {},
) {
  const response = await api(
    serve,
    sandbox,
    "POST",
    `/api/rpc/${id}/${method}`,
    { input },
    locationQuery(directory),
    AbortSignal.timeout(15_000),
  )
  assert.equal(response.status, 200, `${id}.${method} at ${directory}: ${response.text}`)
  return (response.json as { output?: any }).output
}

async function pluginRow(serve: ServeHandle, sandbox: Sandbox, directory: string) {
  const response = await api(serve, sandbox, "GET", "/api/plugin", undefined, locationQuery(directory))
  assert.equal(response.status, 200, response.text)
  const rows = (response.json as { data?: any[] }).data ?? []
  return rows.find((row) => row.id === "opencode-codex-memory")
}

async function activate(serve: ServeHandle, sandbox: Sandbox, directory: string, title: string, expected = "active") {
  fs.mkdirSync(directory, { recursive: true })
  const created = await api(
    serve,
    sandbox,
    "POST",
    "/api/session",
    { title, location: { directory } },
    locationQuery(directory),
  )
  assert.equal(created.status, 200, created.text)
  const sessionID = (created.json as { data?: { id?: string } }).data?.id
  assert.ok(sessionID, created.text)
  const row = await waitFor(
    `plugin ${expected} at ${directory}`,
    async () => {
      const current = await pluginRow(serve, sandbox, directory)
      if (current?.state?.status === "failed" && expected === "active") {
        throw new Error(`memory plugin failed at ${directory}: ${JSON.stringify(current.state)}`)
      }
      return current?.state?.status === expected ? current : false
    },
    { timeoutMs: 45_000, intervalMs: 200 },
  )
  return { sessionID: sessionID!, row }
}

async function ownerStatus(serve: ServeHandle, sandbox: Sandbox, directory: string) {
  return rpc(serve, sandbox, directory, "ocm-reload-e2e", "owner")
}

async function waitForOwners(serve: ServeHandle, sandbox: Sandbox, directories: string[], minimumActive: number) {
  return waitFor(
    `one owner across ${directories.join(", ")}`,
    async () => {
      const rows = await Promise.all(
        directories.map(async (directory) => {
          try {
            const owner = await ownerStatus(serve, sandbox, directory)
            await rpc(serve, sandbox, directory, "opencode-codex-memory", "status", {})
            return owner
          } catch {
            // Location services rebuild before the plugin supervisor finishes
            // registering the replacement RPC handlers.
            return null
          }
        }),
      )
      if (rows.some((row) => row === null)) return false
      const present = rows as any[]
      const generation = present[0]?.generation
      if (typeof generation !== "number") return false
      if (present.some((row) => row.generation !== generation || row.retiring)) return false
      if (present.some((row) => row.active < minimumActive)) return false
      return present[0]
    },
    { timeoutMs: 30_000, intervalMs: 200 },
  )
}

async function memoryStatus(serve: ServeHandle, sandbox: Sandbox, directory: string, sessionID: string) {
  return rpc(serve, sandbox, directory, "opencode-codex-memory", "status", { sessionID })
}

async function assertNote(serve: ServeHandle, sandbox: Sandbox, directory: string, sessionID: string, note: string) {
  const listing = await rpc(serve, sandbox, directory, "opencode-codex-memory", "listMemory", {
    sessionID,
    collection: "all",
    query: note,
    offset: 0,
  })
  const item = listing.items.find((candidate: any) => candidate.excerpt.includes(note))
  assert.ok(item, `note not visible at ${directory}: ${JSON.stringify(listing)}`)
  const document = await rpc(serve, sandbox, directory, "opencode-codex-memory", "readMemoryItem", {
    sessionID,
    path: item.path,
    page: 0,
  })
  assert.ok(document.text.includes(note), `note body missing at ${directory}`)
  return item.path as string
}

async function evict(serve: ServeHandle, sandbox: Sandbox, directory: string) {
  const response = await api(serve, sandbox, "DELETE", "/api/debug/location", undefined, locationQuery(directory))
  assert.equal(response.status, 204, response.text)
}

async function reload(serve: ServeHandle, sandbox: Sandbox) {
  const response = await api(serve, sandbox, "POST", "/api/location/reload")
  assert.equal(response.status, 204, response.text)
}

type ReloadEvent = {
  event: string
  moduleGeneration: string
  directory: string
}

function readReloadEvents(logPath: string): ReloadEvent[] {
  const text = fs.readFileSync(logPath, "utf8").trim()
  return text ? text.split("\n").map((line) => JSON.parse(line) as ReloadEvent) : []
}

function latestSetupModules(events: ReloadEvent[], directories: string[]): Map<string, string> {
  const modules = new Map<string, string>()
  for (const directory of directories) {
    const setup = events.findLast((event) => event.event === "setup-end" && event.directory === directory)
    assert.ok(setup, `no setup-end record for ${directory}`)
    modules.set(directory, setup.moduleGeneration)
  }
  return modules
}

async function waitForReloadModules(
  logPath: string,
  directories: string[],
  previous: Map<string, string>,
  start: number,
): Promise<Map<string, string>> {
  return waitFor(
    `fresh setup/dispose records for ${directories.join(", ")}`,
    () => {
      let events: ReloadEvent[]
      try {
        events = readReloadEvents(logPath)
      } catch {
        return false
      }
      const next = new Map<string, string>()
      for (const directory of directories) {
        const oldModule = previous.get(directory)
        assert.ok(oldModule, `no previous module for ${directory}`)
        const disposed = events.some(
          (event, index) =>
            index >= start &&
            event.event === "dispose-end" &&
            event.directory === directory &&
            event.moduleGeneration === oldModule,
        )
        if (!disposed) return false
        const setupIndex = events.findLastIndex(
          (event, index) => index >= start && event.event === "setup-end" && event.directory === directory,
        )
        if (setupIndex < start) return false
        const setup = events[setupIndex]
        if (setup.moduleGeneration === oldModule) return false
        const setupDisposed = events.some(
          (event, index) =>
            index > setupIndex &&
            event.event === "dispose-end" &&
            event.directory === directory &&
            event.moduleGeneration === setup.moduleGeneration,
        )
        if (setupDisposed) return false
        next.set(directory, setup.moduleGeneration)
      }
      return next
    },
    { timeoutMs: 30_000, intervalMs: 200 },
  )
}

async function waitForDisposals(logPath: string, modules: Map<string, string>, start: number): Promise<void> {
  await waitFor(
    `dispose records for ${[...modules.keys()].join(", ")}`,
    () => {
      let events: ReloadEvent[]
      try {
        events = readReloadEvents(logPath)
      } catch {
        return false
      }
      return [...modules].every(([directory, moduleGeneration]) =>
        events.some(
          (event, index) =>
            index >= start &&
            event.event === "dispose-end" &&
            event.directory === directory &&
            event.moduleGeneration === moduleGeneration,
        ),
      )
    },
    { timeoutMs: 30_000, intervalMs: 200 },
  )
}

function dbHandles(pid: number, home: string) {
  const result = Bun.spawnSync(["lsof", "-nP", "-p", String(pid)], { stdout: "pipe", stderr: "pipe" })
  assert.equal(result.exitCode, 0, `lsof failed for pid ${pid}: ${result.stderr.toString()}`)
  const output = result.stdout.toString()
  const lines = output.split("\n").filter((line) => {
    if (!line.includes(path.join(home, "memory.db"))) return false
    const fd = line.trim().split(/\s+/)[3] ?? ""
    // Linux may append a lock mode, e.g. "15ur" = read/write + read lock.
    return /^\d+u[NrRwWuUxX]?$/.test(fd)
  })
  const mainPath = path.join(home, "memory.db")
  const mainCount = lines.filter((line) => line.endsWith(mainPath)).length
  return { count: lines.length, mainCount, lines }
}

function writeWrapper(sandbox: Sandbox, logPath: string) {
  const directory = path.join(sandbox.root, "wrapper")
  fs.mkdirSync(directory, { recursive: true })
  fs.writeFileSync(
    path.join(directory, "package.json"),
    JSON.stringify({ name: "ocm-reload-e2e-wrapper", type: "module", exports: { ".": "./index.js" } }),
  )
  const entry = path.join(directory, "index.js")
  fs.writeFileSync(
    entry,
    `import fs from "node:fs"
import { randomUUID } from "node:crypto"
import plugin from ${JSON.stringify(pluginEntry)}
import { runtimeOwnerStatusForTest } from ${JSON.stringify(ownerEntry)}

const moduleGeneration = randomUUID()
const logPath = ${JSON.stringify(logPath)}
const definition = {
  id: "ocm-reload-e2e",
  events: {},
  methods: {
    owner: {
      input: { type: "object", properties: {}, additionalProperties: false },
      output: {
        type: "object",
        properties: {
          generation: { type: ["integer", "null"] },
          active: { type: "integer" },
          retiring: { type: "boolean" },
          module: { type: "string" },
        },
        required: ["generation", "active", "retiring", "module"],
        additionalProperties: false,
      },
    },
  },
}

function record(event, ctx, options, extra = {}) {
  fs.appendFileSync(logPath, JSON.stringify({
    event,
    moduleGeneration,
    directory: ctx.location.directory,
    options,
    owner: runtimeOwnerStatusForTest(),
    ...extra,
  }) + "\\n")
}

export default {
  ...plugin,
  async setup(ctx) {
    const conflictHome = process.env.OCM_E2E_CONFLICT_HOME
    const options = conflictHome && ctx.location.directory.includes("conflict")
      ? { ...ctx.options, home: conflictHome }
      : ctx.options
    record("setup-start", ctx, options)
    const handlers = {
      owner: async () => ({ ...runtimeOwnerStatusForTest(), module: moduleGeneration }),
    }
    try {
      await ctx.rpc.register(definition, handlers)
      record("rpc-registered", ctx, options)
    } catch (error) {
      record("rpc-register-error", ctx, options, { error: String(error) })
      throw error
    }
    try {
      const cleanup = await plugin.setup({ ...ctx, options })
      record("setup-end", ctx, options)
      return async () => {
        record("dispose-start", ctx, options)
        try {
          await cleanup?.()
        } finally {
          record("dispose-end", ctx, options)
        }
      }
    } catch (error) {
      record("setup-error", ctx, options, { error: String(error) })
      throw error
    }
  },
}
`,
  )
  return { directory, entry }
}

function writeConfig(sandbox: Sandbox, wrapper: string, home: string) {
  const config = path.join(sandbox.configHome, "opencode", "opencode.json")
  fs.writeFileSync(
    config,
    JSON.stringify(
      {
        plugins: [
          {
            package: wrapper,
            options: { home, generate_memories: false, use_memories: true, version: "v1", test: true },
          },
        ],
      },
      null,
      2,
    ) + "\n",
  )
}

async function main() {
  const sandbox = createSandbox({ bare: true, memoryVersion: "v1" })
  delete sandbox.env.OPENCODE_CODEX_MEMORY_TEST_ROOT
  delete sandbox.env.OPENCODE_CODEX_MEMORY_HOME
  const homeA = path.join(sandbox.root, "home-a")
  const homeB = path.join(sandbox.root, "home-b")
  sandbox.env.OCM_E2E_CONFLICT_HOME = homeB
  const logPath = path.join(sandbox.root, "reload-events.jsonl")
  const wrapper = writeWrapper(sandbox, logPath)
  writeConfig(sandbox, wrapper.directory, homeA)
  const directoryA = path.join(sandbox.root, "location-a")
  const directoryB = path.join(sandbox.root, "location-b")
  const note = "reload survivor note"
  let serve: ServeHandle | undefined
  try {
    serve = await startServe(sandbox)
    await sleep(1500)
    const initialInfo = (await api(serve, sandbox, "GET", "/api/info")).json as { pid: number }
    const [a, b] = await Promise.all([
      activate(serve, sandbox, directoryA, "location A"),
      activate(serve, sandbox, directoryB, "location B"),
    ])
    const initialOwner = await waitForOwners(serve, sandbox, [directoryA, directoryB], 2)

    const saved = await rpc(serve, sandbox, directoryA, "opencode-codex-memory", "saveNote", {
      sessionID: a.sessionID,
      note,
    })
    const notePath = await assertNote(serve, sandbox, directoryB, b.sessionID, note)
    assert.equal(saved.path, notePath)
    await sleep(250)
    const handlesBefore = dbHandles(initialInfo.pid, homeA)
    assert.equal(handlesBefore.mainCount, 1, "expected one main memory DB connection before reloads")

    const generations = new Set<number>([initialOwner.generation])
    const reloadCycles = new Set<string>()
    let currentOwner = initialOwner
    for (let iteration = 0; iteration < reloadCount; iteration++) {
      const beforeEvents = readReloadEvents(logPath)
      const previousModules = latestSetupModules(beforeEvents, [directoryA, directoryB])
      const start = beforeEvents.length
      fs.appendFileSync(wrapper.entry, `\n// reload ${randomUUID()}\n`)
      await reload(serve, sandbox)
      const nextModules = await waitForReloadModules(logPath, [directoryA, directoryB], previousModules, start)
      currentOwner = await waitForOwners(serve, sandbox, [directoryA, directoryB], 2)
      const cycle = JSON.stringify([directoryA, directoryB].map((directory) => nextModules.get(directory)))
      assert.ok(!reloadCycles.has(cycle), `duplicate reload cycle at iteration ${iteration}`)
      reloadCycles.add(cycle)
      generations.add(currentOwner.generation)
      await assertNote(serve, sandbox, directoryB, b.sessionID, note)
      assert.equal(fs.existsSync(homeB), false, "conflicting home opened during identical reload")
    }
    assert.equal(reloadCycles.size, reloadCount, "not every requested reload completed")
    await sleep(250)
    const handlesAfter = dbHandles(initialInfo.pid, homeA)
    assert.equal(handlesAfter.mainCount, 1, "expected one main memory DB connection after reloads")
    assert.equal(
      handlesAfter.count,
      handlesBefore.count,
      `DB descriptors changed across reloads: ${handlesBefore.count} -> ${handlesAfter.count}\nBEFORE\n${handlesBefore.lines.join("\n")}\nAFTER\n${handlesAfter.lines.join("\n")}`,
    )

    await evict(serve, sandbox, directoryB)
    const survivor = await waitForOwners(serve, sandbox, [directoryA], 1)
    assert.equal(survivor.generation, currentOwner.generation)
    await assertNote(serve, sandbox, directoryA, a.sessionID, note)
    const b2 = await activate(serve, sandbox, directoryB, "location B recreated")
    const rejoined = await waitForOwners(serve, sandbox, [directoryA, directoryB], 2)
    assert.equal(rejoined.generation, currentOwner.generation)
    await assertNote(serve, sandbox, directoryB, b2.sessionID, note)

    const conflictDirectory = path.join(sandbox.root, "conflict-c")
    const conflict = await activate(serve, sandbox, conflictDirectory, "conflicting location", "failed")
    assert.match(conflict.row.state.error, /Conflicting memory configuration/)
    const afterConflict = await waitForOwners(serve, sandbox, [directoryA, directoryB], 2)
    assert.equal(afterConflict.generation, currentOwner.generation)
    assert.equal(fs.existsSync(homeB), false, "conflicting setup created its home")
    const beforeEviction = readReloadEvents(logPath)
    const evictionStart = beforeEviction.length
    const retiringModules = latestSetupModules(beforeEviction, [directoryA, directoryB])
    await evict(serve, sandbox, conflictDirectory)
    await evict(serve, sandbox, directoryA)
    await evict(serve, sandbox, directoryB)
    await waitForDisposals(logPath, retiringModules, evictionStart)
    await sleep(250)
    const retiredHandles = dbHandles(initialInfo.pid, homeA)
    assert.equal(
      retiredHandles.count,
      0,
      `old home retained DB descriptors after final drain:\n${retiredHandles.lines.join("\n")}`,
    )

    const nextDirectory = path.join(sandbox.root, "conflict-d")
    const next = await activate(serve, sandbox, nextDirectory, "next owner")
    const nextOwner = await waitForOwners(serve, sandbox, [nextDirectory], 1)
    assert.notEqual(nextOwner.generation, currentOwner.generation)
    const nextStatus = await memoryStatus(serve, sandbox, nextDirectory, next.sessionID)
    assert.equal(nextStatus.memoryRoot, path.join(homeB, "memories"))
    assert.equal(fs.existsSync(path.join(homeB, "memory.db")), true)
    assert.equal(fs.existsSync(path.join(homeA, "memories", "extensions", "ad_hoc", "notes")), true)
    const oldHomeAfterNextBoot = dbHandles(initialInfo.pid, homeA)
    assert.equal(
      oldHomeAfterNextBoot.count,
      0,
      `old home reopened after the next owner booted:\n${oldHomeAfterNextBoot.lines.join("\n")}`,
    )

    await serve.stop()
    serve = await startServe(sandbox)
    await sleep(1500)
    const restartedInfo = (await api(serve, sandbox, "GET", "/api/info")).json as { pid: number }
    assert.notEqual(restartedInfo.pid, initialInfo.pid)
    const restarted = await activate(serve, sandbox, directoryA, "location A after restart")
    await waitForOwners(serve, sandbox, [directoryA], 1)
    const restartedStatus = await memoryStatus(serve, sandbox, directoryA, restarted.sessionID)
    assert.equal(restartedStatus.memoryRoot, path.join(homeA, "memories"))
    await assertNote(serve, sandbox, directoryA, restarted.sessionID, note)

    const events = fs
      .readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
    assert.ok(
      events.some((event) => event.event === "dispose-end"),
      "no dispose evidence",
    )
    assert.ok(new Set(events.map((event) => event.moduleGeneration)).size > 1, "wrapper never reloaded")
    console.log(
      JSON.stringify(
        {
          ok: true,
          hostPid: initialInfo.pid,
          restartedPid: restartedInfo.pid,
          ownerGenerations: [...generations],
          reloadCount,
          reloadCycles: reloadCycles.size,
          nextOwnerGeneration: nextOwner.generation,
          dbHandlesBefore: handlesBefore.count,
          dbHandlesAfter: handlesAfter.count,
          mainDbConnectionsBefore: handlesBefore.mainCount,
          mainDbConnectionsAfter: handlesAfter.mainCount,
          oldHomeHandlesAfterDrain: retiredHandles.count,
          oldHomeHandlesAfterNextBoot: oldHomeAfterNextBoot.count,
          events: events.length,
          notePath,
          sandbox: sandbox.root,
        },
        null,
        2,
      ),
    )
  } finally {
    await serve?.stop()
    sandbox.cleanup()
  }
}

await main()
