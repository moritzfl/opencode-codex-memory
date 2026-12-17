import { describe, it, expect, beforeEach, afterEach } from "bun:test"
import fs from "fs"
import path from "path"
import os from "os"

const TEST_ROOT = path.join(os.tmpdir(), `opencode-codex-memory-prompts-${process.pid}-${Date.now()}`)

beforeEach(() => {
  fs.mkdirSync(TEST_ROOT, { recursive: true })
  process.env.OPENCODE_CODEX_MEMORY_TEST_ROOT = TEST_ROOT
})
afterEach(() => {
  const { applyPluginOptions } = require("../src/options-runtime.js")
  applyPluginOptions({})
  delete process.env.OPENCODE_CODEX_MEMORY_TEST_ROOT
  try {
    fs.rmSync(TEST_ROOT, { recursive: true, force: true })
  } catch {}
})

const PLACEHOLDER_RE = /\{\{ [a-z0-9_]+ \}\}/

describe("buildConsolidationPrompt", () => {
  it("fills every placeholder including the memory-extension blocks", () => {
    const { ensureLayout } = require("../src/workspace.js")
    const { buildConsolidationPrompt } = require("../src/llm.js")
    const { memoryRoot } = require("../src/paths.js")
    ensureLayout()
    const prompt = buildConsolidationPrompt(memoryRoot(), "phase2_workspace_diff.md")
    expect(prompt).not.toMatch(PLACEHOLDER_RE)
    // ensureLayout creates extensions/ → codex renders both extension blocks
    expect(prompt).toContain("Memory extensions (under")
    expect(prompt).toContain("Optional source-specific inputs:")
    expect(prompt).toContain(path.join(memoryRoot(), "extensions"))
    expect(prompt).toContain("phase2_workspace_diff.md")
  })

  it("renders empty extension blocks when extensions/ does not exist", () => {
    const { buildConsolidationPrompt } = require("../src/llm.js")
    const { memoryRoot } = require("../src/paths.js")
    fs.mkdirSync(memoryRoot(), { recursive: true })
    const prompt = buildConsolidationPrompt(memoryRoot(), "phase2_workspace_diff.md")
    expect(prompt).not.toMatch(PLACEHOLDER_RE)
    expect(prompt).not.toContain("Memory extensions (under")
  })

  it("fills the v2 consolidation template without MEMORY.md instructions", () => {
    const { applyPluginOptions } = require("../src/options-runtime.js")
    const { ensureLayout } = require("../src/workspace.js")
    const { buildConsolidationPrompt } = require("../src/llm.js")
    const { memoryRoot } = require("../src/paths.js")
    try {
      applyPluginOptions({ version: "v2" })
      ensureLayout()
      const prompt = buildConsolidationPrompt(memoryRoot(), "phase2_workspace_diff.md")
      expect(prompt).not.toMatch(PLACEHOLDER_RE)
      expect(prompt).toContain("memory_summary.md")
      expect(prompt).not.toContain("Create or update `MEMORY.md`")
      expect(prompt).toContain("session_id=")
      expect(prompt).toContain("phase2_workspace_diff.md")
    } finally {
      applyPluginOptions({})
    }
  })
})

describe("buildMemorySystemPrompt (read_path.md)", () => {
  it("re-reads a same-mtime rewrite of the summary", () => {
    const { ensureMemoryLayout, buildMemorySystemPrompt, invalidateCache } = require("../src/source.js")
    const { memorySummaryPath } = require("../src/paths.js")
    ensureMemoryLayout()
    invalidateCache()
    const stamp = new Date("2026-01-01T00:00:00Z")
    fs.writeFileSync(memorySummaryPath(), "first summary\n")
    fs.utimesSync(memorySummaryPath(), stamp, stamp)
    expect(buildMemorySystemPrompt(true)).toContain("first summary")
    fs.writeFileSync(memorySummaryPath(), "second, longer summary\n")
    fs.utimesSync(memorySummaryPath(), stamp, stamp)
    expect(buildMemorySystemPrompt(true)).toContain("second, longer summary")
  })

  it("keeps the port's citation contract and memory tool guidance", () => {
    const { ensureMemoryLayout, buildMemorySystemPrompt } = require("../src/source.js")
    const { memorySummaryPath } = require("../src/paths.js")
    ensureMemoryLayout()
    fs.writeFileSync(memorySummaryPath(), "v1\n\n## User Profile\ntest\n")
    const prompt = buildMemorySystemPrompt(true)!
    expect(prompt).not.toMatch(PLACEHOLDER_RE)
    // citation.ts parses these exact tags — read_path must instruct them
    expect(prompt).toContain("<memory-citation>")
    expect(prompt).toContain("<session_ids>")
    expect(prompt).not.toContain("oai-mem-citation")
    expect(prompt).not.toContain("rollout_ids")
    // the memory dir lives outside the workspace: tools are the read/write path
    expect(prompt).toContain("memory_search")
    expect(prompt).toContain("memory_read")
    expect(prompt).toContain("memory_add_note")
    expect(prompt).not.toContain("not tools inside `execute`")
    // memory skills are files; OpenCode's native `skill` tool cannot load them
    expect(prompt).toContain("are memory runbooks, not OpenCode skills")
    expect(prompt).toContain("open `SKILL.md` with memory_read (or a file read), never with the `skill` tool.")
  })

  it("injects summary skill links as plain runbook paths", () => {
    const { ensureMemoryLayout, buildMemorySystemPrompt, invalidateCache } = require("../src/source.js")
    const { memorySummaryPath } = require("../src/paths.js")
    ensureMemoryLayout()
    invalidateCache()
    fs.writeFileSync(
      memorySummaryPath(),
      "v1\n\n## General Tips\n- Release: bump the version. [skill](skills/release-commit/SKILL.md)\n- Docs: [guide](docs/guide.md)\n",
    )
    const prompt = buildMemorySystemPrompt(true)!
    expect(prompt).toContain("- Release: bump the version. runbook `skills/release-commit/SKILL.md`")
    expect(prompt).not.toContain("[skill](")
    expect(prompt).toContain("[guide](docs/guide.md)")
    expect(fs.readFileSync(memorySummaryPath(), "utf8")).toContain("[skill](skills/release-commit/SKILL.md)")
  })

  it("falls back to codex's file-based guidance when dedicated_tools is off", () => {
    const { ensureMemoryLayout, buildMemorySystemPrompt } = require("../src/source.js")
    const { memorySummaryPath, memoryRoot } = require("../src/paths.js")
    ensureMemoryLayout()
    fs.writeFileSync(memorySummaryPath(), "v1\n\n## User Profile\ntest\n")
    const prompt = buildMemorySystemPrompt(false)!
    expect(prompt).not.toMatch(PLACEHOLDER_RE)
    // no references to tools that are not registered
    expect(prompt).not.toContain("memory_search")
    expect(prompt).not.toContain("memory_read")
    expect(prompt).not.toContain("memory_add_note")
    // codex-style direct file access instead
    expect(prompt).toContain(`Search ${memoryRoot()}/MEMORY.md using those keywords.`)
    expect(prompt).toContain(`Write your update in ${memoryRoot()}/extensions/ad_hoc/notes/`)
    expect(prompt).toContain("open `SKILL.md` with a file read, never with the `skill` tool.")
    // citation contract is tool-independent and must survive
    expect(prompt).toContain("<memory-citation>")
    expect(prompt).toContain("<session_ids>")
  })

  it("v2 injects recap-oriented guidance without a MEMORY.md hop", () => {
    const { applyPluginOptions } = require("../src/options-runtime.js")
    const { ensureMemoryLayout, buildMemorySystemPrompt, invalidateCache } = require("../src/source.js")
    const { memorySummaryPath, memoryRoot } = require("../src/paths.js")
    try {
      applyPluginOptions({ version: "v2" })
      ensureMemoryLayout()
      fs.writeFileSync(memorySummaryPath(), "v1\n\n## User Profile\ntest\n")
      invalidateCache()
      const prompt = buildMemorySystemPrompt(true)!
      expect(prompt).not.toMatch(PLACEHOLDER_RE)
      expect(prompt).toContain("<memory-citation>")
      expect(prompt).toContain("<session_ids>")
      expect(prompt).toContain("memory_search")
      expect(prompt).toContain("memory_read")
      expect(prompt).toContain("memory_add_note")
      expect(prompt).toContain("not tools inside `execute`")
      expect(prompt).not.toContain("MEMORY.md")
      expect(prompt).toContain("rollout_summaries/")
      const files = buildMemorySystemPrompt(false)!
      expect(files).not.toContain("memory_search")
      expect(files).not.toContain("not tools inside `execute`")
      expect(files).toContain(`Search ${memoryRoot()}/rollout_summaries/`)
      expect(files).not.toContain("MEMORY.md")
    } finally {
      applyPluginOptions({})
      invalidateCache()
    }
  })

  it.each(["x", "ö", "😀"])("caps oversized V2 %s summaries by UTF-8 bytes without changing the file", (char) => {
    const { applyPluginOptions } = require("../src/options-runtime.js")
    const { ensureMemoryLayout, buildMemorySystemPrompt, invalidateCache } = require("../src/source.js")
    const { memorySummaryPath } = require("../src/paths.js")
    applyPluginOptions({ version: "v2" })
    ensureMemoryLayout()
    const summary = "v1\n\nHEAD\n" + char.repeat(12000) + "\nTAIL"
    fs.writeFileSync(memorySummaryPath(), summary)
    invalidateCache()
    const prompt = buildMemorySystemPrompt(true)!
    const injected = prompt
      .split("========= MEMORY_SUMMARY BEGINS =========\n")[1]!
      .split("\n========= MEMORY_SUMMARY ENDS =========")[0]!
    expect(Buffer.byteLength(injected)).toBeLessThan(10000)
    expect(injected.startsWith("v1\n\nHEAD\n")).toBe(true)
    expect(injected.endsWith("\nTAIL")).toBe(true)
    expect(injected).toContain("[...truncated...]")
    expect(injected).not.toContain("\uFFFD")
    expect(buildMemorySystemPrompt(true)).toBe(prompt)
    expect(fs.readFileSync(memorySummaryPath(), "utf8")).toBe(summary)
    invalidateCache()
  })

  it("refuses to inject when the memory root is a symlink", () => {
    const { buildMemorySystemPrompt, invalidateCache } = require("../src/source.js")
    const { memoryRoot, memorySummaryPath } = require("../src/paths.js")
    const real = path.join(TEST_ROOT, "real-memories")
    fs.mkdirSync(real, { recursive: true })
    fs.writeFileSync(path.join(real, "memory_summary.md"), "v1\n\nsecret from redirected root\n")
    // memoryRoot() = TEST_ROOT/memories — replace with a symlink.
    fs.symlinkSync(real, memoryRoot())
    invalidateCache()
    expect(buildMemorySystemPrompt(true)).toBeNull()
    expect(() => {
      const { ensureMemoryLayout } = require("../src/source.js")
      ensureMemoryLayout()
    }).toThrow(/symlink/)
    // sanity: summary path would have been readable without the guard
    expect(fs.readFileSync(memorySummaryPath(), "utf8")).toContain("secret")
  })

  it("refuses to inject when memory_summary.md is a symlink", () => {
    const { buildMemorySystemPrompt, invalidateCache } = require("../src/source.js")
    const { memoryRoot, memorySummaryPath } = require("../src/paths.js")
    const outside = path.join(TEST_ROOT, "outside-summary.md")
    fs.mkdirSync(memoryRoot(), { recursive: true })
    fs.writeFileSync(outside, "v1\n\nsecret from outside the memory root\n")
    fs.symlinkSync(outside, memorySummaryPath())
    invalidateCache()

    expect(buildMemorySystemPrompt(true)).toBeNull()
  })

  it("does not follow a summary swapped to a symlink after path validation", () => {
    const { buildMemorySystemPrompt, invalidateCache } = require("../src/source.js")
    const { memoryRoot, memorySummaryPath } = require("../src/paths.js")
    const summary = memorySummaryPath()
    const outside = path.join(TEST_ROOT, "raced-outside-summary.md")
    fs.mkdirSync(memoryRoot(), { recursive: true })
    fs.writeFileSync(summary, "v1\n\nsafe summary\n")
    fs.writeFileSync(outside, "v1\n\nsecret from raced symlink\n")

    const originalOpen = fs.openSync
    let swapped = false
    ;(fs as any).openSync = (file: any, flags: any, mode?: any) => {
      if (!swapped && file === summary) {
        swapped = true
        fs.unlinkSync(summary)
        fs.symlinkSync(outside, summary)
      }
      return originalOpen(file, flags, mode)
    }
    try {
      invalidateCache()
      expect(buildMemorySystemPrompt(true)).toBeNull()
      expect(swapped).toBe(true)
    } finally {
      ;(fs as any).openSync = originalOpen
    }
  })
})

describe("template placeholder inventory", () => {
  it("templates contain only placeholders the code fills", () => {
    const dir = path.join(import.meta.dirname, "..", "src", "templates")
    const known: Record<string, string[]> = {
      "read_path.md": ["base_path", "memory_summary", "search_step", "skill_step", "update_instructions"],
      "read_path_v2.md": ["base_path", "memory_summary", "search_step", "update_instructions"],
      "consolidation.md": [
        "memory_root",
        "phase2_workspace_diff_file",
        "memory_extensions_folder_structure",
        "memory_extensions_primary_inputs",
      ],
      "consolidation_v2.md": [
        "memory_root",
        "phase2_workspace_diff_file",
        "memory_extensions_folder_structure",
        "memory_extensions_primary_inputs",
      ],
      "stage_one_input.md": ["session_id", "session_cwd", "transcript"],
      "stage_one_input_v2.md": ["session_id", "session_cwd", "session_git_branch", "transcript"],
      "stage_one_system.md": [],
      "stage_one_system_v2.md": [],
    }
    for (const [file, allowed] of Object.entries(known)) {
      const text = fs.readFileSync(path.join(dir, file), "utf8")
      const found = [...text.matchAll(/\{\{ ([a-z0-9_]+) \}\}/g)].map((m) => m[1])
      const unexpected = found.filter((name) => !allowed.includes(name))
      expect({ file, unexpected }).toEqual({ file, unexpected: [] })
    }
  })

  it("read_path_v2 keeps the port citation contract and has no MEMORY.md hop", () => {
    const text = fs.readFileSync(path.join(import.meta.dirname, "..", "src", "templates", "read_path_v2.md"), "utf8")
    expect(text).toContain("<memory-citation>")
    expect(text).toContain("<session_ids>")
    expect(text).toContain("ses_")
    expect(text).not.toContain("oai-mem-citation")
    expect(text).not.toContain("rollout_ids")
    expect(text).not.toContain("MEMORY.md")
    expect(text).toContain("rollout_summaries/")
    expect(text).toContain("{{ search_step }}")
    expect(text).toContain("{{ update_instructions }}")
  })
})
