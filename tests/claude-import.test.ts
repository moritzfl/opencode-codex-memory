import { describe, it, expect, beforeEach, afterEach, spyOn } from "bun:test"
import fs from "fs"
import path from "path"
import os from "os"

const TEST_ROOT = path.join(os.tmpdir(), `opencode-codex-memory-claude-import-${process.pid}-${Date.now()}`)
const CLAUDE_HOME = path.join(TEST_ROOT, "claude-home")

beforeEach(() => {
  fs.mkdirSync(path.join(TEST_ROOT, "plugin"), { recursive: true })
  process.env.OPENCODE_CODEX_MEMORY_TEST_ROOT = path.join(TEST_ROOT, "plugin")
})
afterEach(() => {
  delete process.env.OPENCODE_CODEX_MEMORY_TEST_ROOT
  try {
    fs.rmSync(TEST_ROOT, { recursive: true, force: true })
  } catch {}
})

function mod() {
  return require("../src/claude-import.js")
}
function pluginMemoryRoot(): string {
  return require("../src/paths.js").memoryRoot()
}

function writeProjectSession(projectRoot: string, projectCwd: string): void {
  fs.mkdirSync(projectCwd, { recursive: true })
  fs.mkdirSync(projectRoot, { recursive: true })
  fs.writeFileSync(
    path.join(projectRoot, "session.jsonl"),
    JSON.stringify({
      type: "user",
      cwd: projectCwd,
      timestamp: "2026-07-13T00:00:00Z",
      message: { content: "remember this" },
    }) + "\n",
  )
}

function seedProject(key: string, cwdName: string, files: Record<string, string>): string {
  const projectRoot = path.join(CLAUDE_HOME, "projects", key)
  const memoryDir = path.join(projectRoot, "memory")
  fs.mkdirSync(memoryDir, { recursive: true })
  writeProjectSession(projectRoot, path.join(TEST_ROOT, cwdName))
  for (const [rel, body] of Object.entries(files)) {
    const target = path.join(memoryDir, rel)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, body)
  }
  return memoryDir
}

describe("discoverExternalMemoryFiles", () => {
  it("finds nested markdown under projects/*/memory and resolves cwd", () => {
    const { discoverExternalMemoryFiles } = mod()
    seedProject("project-a", "cwd-a", {
      "MEMORY.md": "project A memory",
      "topics/release.md": "release notes",
    })
    seedProject("project-b", "cwd-b", { "MEMORY.md": "project B memory" })

    const files = discoverExternalMemoryFiles(CLAUDE_HOME)
    expect(
      files.map((f: { projectKey: string; relativePath: string }) => `${f.projectKey}:${f.relativePath}`).sort(),
    ).toEqual(["project-a:MEMORY.md", "project-a:topics/release.md", "project-b:MEMORY.md"])
    const a = files.find((f: { projectKey: string }) => f.projectKey === "project-a")
    expect(a.projectCwd).toBe(fs.realpathSync.native(path.join(TEST_ROOT, "cwd-a")))
  })

  it("skips symlinks and unsafe project keys", () => {
    const { discoverExternalMemoryFiles } = mod()
    seedProject("ok", "cwd-ok", { "MEMORY.md": "ok" })
    fs.mkdirSync(path.join(CLAUDE_HOME, "projects", ".hidden", "memory"), { recursive: true })
    fs.writeFileSync(path.join(CLAUDE_HOME, "projects", ".hidden", "memory", "x.md"), "nope")
    const mem = path.join(CLAUDE_HOME, "projects", "ok", "memory")
    fs.symlinkSync(path.join(TEST_ROOT, "outside.md"), path.join(mem, "link.md"))
    fs.writeFileSync(path.join(TEST_ROOT, "outside.md"), "outside")

    const files = discoverExternalMemoryFiles(CLAUDE_HOME)
    expect(files.map((f: { relativePath: string }) => f.relativePath)).toEqual(["MEMORY.md"])
  })

  it("only scans sessions for selected projects with importable Markdown", () => {
    const root = path.dirname(seedProject("empty", "cwd", { "ignore.txt": "ignored" }))
    const excluded = path.dirname(seedProject("excluded", "other", { "MEMORY.md": "ignored" }))
    const spy = spyOn(fs, "readdirSync")
    try {
      expect(mod().discoverExternalMemoryFiles(CLAUDE_HOME, new Set(["empty"]))).toEqual([])
      expect(spy.mock.calls.some(([dir]) => dir === root || dir === excluded)).toBe(false)
    } finally {
      spy.mockRestore()
    }
  })
})

describe("syncClaudeImport", () => {
  it("is a no-op when disabled or claude home missing", () => {
    const { syncClaudeImport } = mod()
    expect(syncClaudeImport({ enabled: false }).changed).toBe(false)
    expect(syncClaudeImport({ enabled: true, claude_home: path.join(TEST_ROOT, "missing") }).changed).toBe(false)
    expect(fs.existsSync(path.join(pluginMemoryRoot(), "extensions", "external_agent_import"))).toBe(false)
  })

  it("copies selected projects with scope.json and is idempotent", () => {
    const { syncClaudeImport } = mod()
    seedProject("project-a", "cwd-a", {
      "MEMORY.md": "project A memory",
      "release-process.md": "process",
    })
    seedProject("project-b", "cwd-b", { "MEMORY.md": "project B memory" })

    const first = syncClaudeImport({ enabled: true, claude_home: CLAUDE_HOME, projects: ["project-a"] })
    expect(first.changed).toBe(true)
    expect(first.synchronizedProjects).toEqual(["project-a"])
    expect(first.failures).toEqual([])

    const res = path.join(pluginMemoryRoot(), "extensions", "external_agent_import", "resources", "project-a")
    expect(fs.readFileSync(path.join(res, "MEMORY.md"), "utf8")).toBe("project A memory")
    expect(fs.readFileSync(path.join(res, "release-process.md"), "utf8")).toBe("process")
    const scope = JSON.parse(fs.readFileSync(path.join(res, "scope.json"), "utf8"))
    expect(scope.cwd).toBe(fs.realpathSync.native(path.join(TEST_ROOT, "cwd-a")))
    expect(
      fs.existsSync(path.join(pluginMemoryRoot(), "extensions", "external_agent_import", "resources", "project-b")),
    ).toBe(false)
    const instructions = fs.readFileSync(
      path.join(pluginMemoryRoot(), "extensions", "external_agent_import", "instructions.md"),
      "utf8",
    )
    expect(instructions).toContain("scope.json")
    expect(instructions).toContain("extension_resource_files")

    expect(syncClaudeImport({ enabled: true, claude_home: CLAUDE_HOME, projects: ["project-a"] }).changed).toBe(false)
  })

  it("imports all projects with cwd when no allowlist is set", () => {
    const { syncClaudeImport } = mod()
    seedProject("project-a", "cwd-a", { "MEMORY.md": "A" })
    seedProject("project-b", "cwd-b", { "MEMORY.md": "B" })
    const r = syncClaudeImport({ enabled: true, claude_home: CLAUDE_HOME })
    expect(r.synchronizedProjects.sort()).toEqual(["project-a", "project-b"])
    expect(
      fs.existsSync(
        path.join(pluginMemoryRoot(), "extensions", "external_agent_import", "resources", "project-b", "MEMORY.md"),
      ),
    ).toBe(true)
  })

  it("re-syncs changed content and drops removed source files", () => {
    const { syncClaudeImport } = mod()
    const mem = seedProject("project-a", "cwd-a", {
      "MEMORY.md": "v1",
      "topic.md": "topic",
    })
    syncClaudeImport({ enabled: true, claude_home: CLAUDE_HOME, projects: ["project-a"] })
    fs.unlinkSync(path.join(mem, "topic.md"))
    fs.writeFileSync(path.join(mem, "MEMORY.md"), "v2")
    fs.writeFileSync(path.join(mem, "new.md"), "new")

    const r = syncClaudeImport({ enabled: true, claude_home: CLAUDE_HOME, projects: ["project-a"] })
    expect(r.changed).toBe(true)
    const res = path.join(pluginMemoryRoot(), "extensions", "external_agent_import", "resources", "project-a")
    expect(fs.readFileSync(path.join(res, "MEMORY.md"), "utf8")).toBe("v2")
    expect(fs.existsSync(path.join(res, "topic.md"))).toBe(false)
    expect(fs.readFileSync(path.join(res, "new.md"), "utf8")).toBe("new")
  })

  it("removes resources when the source project disappears", () => {
    const { syncClaudeImport } = mod()
    seedProject("project-a", "cwd-a", { "MEMORY.md": "A" })
    syncClaudeImport({ enabled: true, claude_home: CLAUDE_HOME })
    fs.rmSync(path.join(CLAUDE_HOME, "projects", "project-a"), { recursive: true, force: true })
    const r = syncClaudeImport({ enabled: true, claude_home: CLAUDE_HOME })
    expect(r.changed).toBe(true)
    expect(
      fs.existsSync(path.join(pluginMemoryRoot(), "extensions", "external_agent_import", "resources", "project-a")),
    ).toBe(false)
  })

  it("removes stale names before importing a case-only rename", () => {
    const { syncClaudeImport, ownedProjectKeys } = mod()
    const options = { enabled: true, claude_home: CLAUDE_HOME }
    const old = path.dirname(seedProject("project-a", "cwd-a", { "MEMORY.md": "A" }))
    syncClaudeImport(options)
    const temp = path.join(CLAUDE_HOME, "projects", "intermediate")
    fs.renameSync(old, temp)
    fs.renameSync(temp, path.join(CLAUDE_HOME, "projects", "Project-a"))

    expect(syncClaudeImport(options).synchronizedProjects).toEqual(["project-a", "Project-a"])
    expect(ownedProjectKeys()).toEqual(["Project-a"])
    expect(syncClaudeImport(options).changed).toBe(false)
  })

  it("leaves unowned resources alone when an allowlisted source is missing", () => {
    const target = path.join(pluginMemoryRoot(), "extensions/external_agent_import/resources/metadata")
    fs.mkdirSync(target, { recursive: true })
    fs.writeFileSync(path.join(target, "keep.md"), "keep")
    fs.mkdirSync(CLAUDE_HOME)
    const result = mod().syncClaudeImport({ enabled: true, claude_home: CLAUDE_HOME, projects: ["metadata"] })
    expect(result.changed).toBe(false)
    expect(fs.readFileSync(path.join(target, "keep.md"), "utf8")).toBe("keep")
  })

  it("rejects an invalid selection before writing or pruning any project", () => {
    const { syncClaudeImport, ownedProjectKeys } = mod()
    const options = { enabled: true, claude_home: CLAUDE_HOME }
    seedProject("old", "cwd-a", { "MEMORY.md": "A" })
    syncClaudeImport(options)
    seedProject("new", "cwd-b", { "MEMORY.md": "B" })
    for (const key of ["", ".", "..", ".hidden", "new/", "sub/dir", "sub\\dir", "/new"]) {
      expect(() => syncClaudeImport({ ...options, projects: ["new", key] })).toThrow("project")
    }
    expect(ownedProjectKeys()).toEqual(["old"])
  })

  it("skips projects without a resolvable cwd and does not create them", () => {
    const { syncClaudeImport } = mod()
    const projectRoot = path.join(CLAUDE_HOME, "projects", "orphan")
    fs.mkdirSync(path.join(projectRoot, "memory"), { recursive: true })
    fs.writeFileSync(path.join(projectRoot, "memory", "MEMORY.md"), "no session")
    const r = syncClaudeImport({ enabled: true, claude_home: CLAUDE_HOME })
    expect(r.skippedNoCwd).toEqual(["orphan"])
    expect(r.synchronizedProjects).toEqual([])
    expect(
      fs.existsSync(path.join(pluginMemoryRoot(), "extensions", "external_agent_import", "resources", "orphan")),
    ).toBe(false)
  })

  it("preserves a scoped import when its project cwd becomes unavailable", () => {
    const { syncClaudeImport } = mod()
    seedProject("project-a", "cwd-a", { "MEMORY.md": "A" })
    const options = { enabled: true, claude_home: CLAUDE_HOME }
    syncClaudeImport(options)
    fs.renameSync(path.join(TEST_ROOT, "cwd-a"), path.join(TEST_ROOT, "moved-cwd"))
    const target = path.join(pluginMemoryRoot(), "extensions/external_agent_import/resources/project-a")
    const scope = fs.readFileSync(path.join(target, "scope.json"), "utf8")
    const result = syncClaudeImport(options)
    expect(result.changed).toBe(false)
    expect(result.skippedNoCwd).toEqual(["project-a"])
    expect(fs.readFileSync(path.join(target, "MEMORY.md"), "utf8")).toBe("A")
    expect(fs.readFileSync(path.join(target, "scope.json"), "utf8")).toBe(scope)
    fs.unlinkSync(path.join(target, "scope.json"))
    expect(syncClaudeImport(options).changed).toBe(true)
    expect(fs.existsSync(target)).toBe(false)
  })

  it.each(["projects", "projects/project-a", "projects/project-a/memory", "projects/project-a/memory/topics"])(
    "preserves imports when discovery cannot read %s",
    (relative) => {
      const { syncClaudeImport } = mod()
      seedProject("project-a", "cwd-a", { "MEMORY.md": "A", "topics/extra.md": "details" })
      const options = { enabled: true, claude_home: CLAUDE_HOME }
      syncClaudeImport(options)
      const target = path.join(pluginMemoryRoot(), "extensions/external_agent_import/resources/project-a")
      const readdir = fs.readdirSync
      const blocked = path.join(CLAUDE_HOME, relative)
      const spy = spyOn(fs, "readdirSync").mockImplementation(((dir: any, opts: any) => {
        if (String(dir) === blocked) throw Object.assign(new Error("EACCES: source unreadable"), { code: "EACCES" })
        return readdir(dir, opts)
      }) as any)
      try {
        expect(() => syncClaudeImport(options)).toThrow("EACCES")
        expect(fs.readFileSync(path.join(target, "MEMORY.md"), "utf8")).toBe("A")
        expect(fs.readFileSync(path.join(target, "topics/extra.md"), "utf8")).toBe("details")
      } finally {
        spy.mockRestore()
      }
      expect(syncClaudeImport(options).changed).toBe(false)
    },
  )

  it("does not treat source metadata errors as missing directories", () => {
    const { syncClaudeImport } = mod()
    const memory = seedProject("project-a", "cwd-a", { "MEMORY.md": "A" })
    const options = { enabled: true, claude_home: CLAUDE_HOME }
    syncClaudeImport(options)
    const lstat = fs.lstatSync
    const spy = spyOn(fs, "lstatSync").mockImplementation(((file: any, opts: any) => {
      if (String(file) === memory) throw Object.assign(new Error("EIO: source unavailable"), { code: "EIO" })
      return lstat(file, opts)
    }) as any)
    try {
      expect(() => syncClaudeImport(options)).toThrow("EIO")
      expect(
        fs.readFileSync(
          path.join(pluginMemoryRoot(), "extensions/external_agent_import/resources/project-a/MEMORY.md"),
          "utf8",
        ),
      ).toBe("A")
    } finally {
      spy.mockRestore()
    }
  })

  it("prunes owned projects outside a tightened allowlist", () => {
    const { syncClaudeImport } = mod()
    seedProject("project-a", "cwd-a", { "MEMORY.md": "A" })
    seedProject("project-b", "cwd-b", { "MEMORY.md": "B" })
    syncClaudeImport({ enabled: true, claude_home: CLAUDE_HOME })
    const r = syncClaudeImport({ enabled: true, claude_home: CLAUDE_HOME, projects: ["project-a"] })
    expect(r.changed).toBe(true)
    expect(
      fs.existsSync(path.join(pluginMemoryRoot(), "extensions", "external_agent_import", "resources", "project-b")),
    ).toBe(false)
    expect(
      fs.existsSync(
        path.join(pluginMemoryRoot(), "extensions", "external_agent_import", "resources", "project-a", "MEMORY.md"),
      ),
    ).toBe(true)
  })

  it("survives extension pruning (nested untimestamped resources)", () => {
    const { syncClaudeImport } = mod()
    const { ensureLayout, pruneExtensionResources } = require("../src/workspace.js")
    ensureLayout()
    seedProject("project-a", "cwd-a", { "MEMORY.md": "A" })
    syncClaudeImport({ enabled: true, claude_home: CLAUDE_HOME })
    pruneExtensionResources(0)
    expect(
      fs.readFileSync(
        path.join(pluginMemoryRoot(), "extensions", "external_agent_import", "resources", "project-a", "MEMORY.md"),
        "utf8",
      ),
    ).toBe("A")
  })

  it("first-run ordering surfaces copies as additions in the workspace diff", async () => {
    const { syncClaudeImport } = mod()
    const { ensureLayout } = require("../src/workspace.js")
    const { ensureBaseline, captureWorkspaceDiff } = require("../src/git-baseline.js")
    seedProject("project-a", "cwd-a", { "MEMORY.md": "A" })
    ensureLayout()
    expect(await ensureBaseline()).toBe(true)
    expect(syncClaudeImport({ enabled: true, claude_home: CLAUDE_HOME }).changed).toBe(true)
    const diff = await captureWorkspaceDiff()
    const added = diff.changes.filter((c: { status: string }) => c.status === "A").map((c: { path: string }) => c.path)
    expect(added).toContain("extensions/external_agent_import/instructions.md")
    expect(added).toContain("extensions/external_agent_import/resources/project-a/MEMORY.md")
    expect(added).toContain("extensions/external_agent_import/resources/project-a/scope.json")
  })
})

describe("projectCwdFromSessions", () => {
  it("checks only the four newest sessions, breaking mtime ties by descending filename", () => {
    const root = path.dirname(seedProject("project-a", "cwd-a", { "MEMORY.md": "A" }))
    const session = path.join(root, "session.jsonl")
    fs.utimesSync(session, 1000, 1000)
    for (let i = 0; i < 4; i++) fs.writeFileSync(path.join(root, `${i}.jsonl`), "{}")
    expect(mod().projectCwdFromSessions(root)).toBeNull()
    fs.unlinkSync(path.join(root, "0.jsonl"))
    expect(mod().projectCwdFromSessions(root)).toBe(fs.realpathSync.native(path.join(TEST_ROOT, "cwd-a")))

    const latest = path.join(root, "z.jsonl")
    fs.writeFileSync(latest, JSON.stringify({ cwd: root }))
    fs.utimesSync(latest, 1000, 1000)
    expect(mod().projectCwdFromSessions(root)).toBe(fs.realpathSync.native(root))
  })

  it("uses complete records within 64 KiB, including a final record at EOF", () => {
    const root = path.dirname(seedProject("project-a", "cwd-a", { "MEMORY.md": "A" }))
    const session = path.join(root, "session.jsonl")
    const record = JSON.stringify({ cwd: root })
    const prefix = `${JSON.stringify({ type: "summary" })}\r\n${record}\r\n`
    fs.writeFileSync(session, prefix + " ".repeat(65535 - Buffer.byteLength(prefix)) + "é")
    expect(mod().projectCwdFromSessions(root)).toBe(fs.realpathSync.native(root))
    const exact = " ".repeat(65536 - Buffer.byteLength(record)) + record
    fs.writeFileSync(session, exact)
    expect(mod().projectCwdFromSessions(root)).toBe(fs.realpathSync.native(root))
    fs.writeFileSync(session, exact + "\n")
    expect(mod().projectCwdFromSessions(root)).toBeNull()
  })

  it("takes each session's first cwd and falls back when it no longer resolves", () => {
    const root = path.dirname(seedProject("project-a", "cwd-a", { "MEMORY.md": "A" }))
    fs.utimesSync(path.join(root, "session.jsonl"), 1000, 1000)
    const older = fs.realpathSync.native(path.join(TEST_ROOT, "cwd-a"))
    const latest = path.join(root, "new.jsonl")
    const gone = JSON.stringify({ cwd: path.join(TEST_ROOT, "gone") })
    const later = JSON.stringify({ cwd: root })

    for (const first of [gone, JSON.stringify({ cwd: "relative" })]) {
      fs.writeFileSync(latest, `${first}\n${later}`)
      expect(mod().projectCwdFromSessions(root)).toBe(older)
      // Truncated, but the starting cwd was read: the older session still applies.
      fs.writeFileSync(latest, `${first}\n${" ".repeat(65536)}\n`)
      expect(mod().projectCwdFromSessions(root)).toBe(older)
    }
  })

  it("ignores a session continued elsewhere", () => {
    const root = path.dirname(seedProject("project-a", "cwd-a", { "MEMORY.md": "A" }))
    fs.utimesSync(path.join(root, "session.jsonl"), 1000, 1000)
    const stub = [{ cwd: root }, { type: "continued-in", continuedInSessionId: "next" }]
    const records = stub.map((record) => JSON.stringify(record)).join("\n")
    fs.writeFileSync(path.join(root, "new.jsonl"), records)
    expect(mod().projectCwdFromSessions(root)).toBe(fs.realpathSync.native(path.join(TEST_ROOT, "cwd-a")))
    fs.writeFileSync(path.join(root, "new.jsonl"), `${records}\n${" ".repeat(65536)}\n`)
    expect(mod().projectCwdFromSessions(root)).toBeNull()
  })

  it("keeps the previous copy when a truncated session could change the scope", () => {
    const { syncClaudeImport } = mod()
    const memory = seedProject("project-a", "cwd-a", { "MEMORY.md": "A" })
    const root = path.dirname(memory)
    const options = { enabled: true, claude_home: CLAUDE_HOME }
    syncClaudeImport(options)
    fs.utimesSync(path.join(root, "session.jsonl"), 1000, 1000)
    fs.writeFileSync(path.join(memory, "MEMORY.md"), "changed")
    fs.writeFileSync(path.join(root, "new.jsonl"), "{}\n" + " ".repeat(65536) + "\n" + JSON.stringify({ cwd: root }))

    const result = syncClaudeImport(options)
    expect(result.skippedNoCwd).toEqual(["project-a"])
    expect(result.changed).toBe(false)
    const target = path.join(pluginMemoryRoot(), "extensions/external_agent_import/resources/project-a")
    expect(fs.readFileSync(path.join(target, "MEMORY.md"), "utf8")).toBe("A")
  })
})
