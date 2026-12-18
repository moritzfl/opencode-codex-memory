import { describe, it, expect, beforeEach, afterEach } from "bun:test"
import { Database } from "bun:sqlite"
import assert from "node:assert/strict"
import fs from "fs"
import os from "os"
import path from "path"
import vm from "node:vm"
import { setup, waitForV2BackgroundTasks, resetV2ModuleStateForTest } from "../src/v2/plugin.js"
import { setV2Context, resetV2ShimStateForTest } from "../src/v2/shim.js"
import { setV2ServiceDependenciesForTest } from "../src/v2/service.js"
import { setPluginInput } from "../src/llm.js"
import { pluginOptions, resetPluginOptions, reserveMemoryConfig } from "../src/options.js"
import { resetAgentHealth } from "../src/agent-health.js"
import { MemoryStore, PHASE2_COOLDOWN_MS } from "../src/store.js"
import { parseMemoryStatus } from "../src/v2/status-rpc.js"
import { memoryMessages, noticeDetail, retryActionLabel } from "../src/v2/panel-messages.js"
import { diagnosticRows, isMemoryRunning } from "../src/v2/panel-status.js"
import { closeDb, openDb, resetDbForBoot } from "../src/db.js"
import { withMemoryVersion } from "../src/memory-version.js"
import { resetDiscoveryCacheForTest } from "../src/capture.js"
import { memoryRetryStatus } from "../src/retry.js"
import { noteProviderCapacityExhausted, PROVIDER_CAPACITY_BACKOFF_MS, resetRateLimitForTest } from "../src/ratelimit.js"
import { hydrateSessionState, SESSION_METADATA_KEY } from "../src/session-state.js"
import { sessionMemoryVersion } from "../src/session-version.js"
import { isRestartRequired } from "../src/restart-error.js"

const TEST_ROOT = path.join(os.tmpdir(), `ocm-v2plugin-${process.pid}`)

function errorTree(value: unknown): string {
  if (value === null || typeof value !== "object") return String(value)
  const record = value as any
  return [
    typeof record.message === "string" ? record.message : String(value),
    ...(Array.isArray(record.errors) ? record.errors.map(errorTree) : []),
    record.cause ? errorTree(record.cause) : "",
  ].join("\n")
}

function fakeCtx(options: Record<string, unknown> = {}, events: any[] = []) {
  const added: any[] = []
  const toolTransforms: ((editor: any) => void)[] = []
  let toolReloads = 0
  const rebuildTools = () => {
    added.length = 0
    for (const transform of toolTransforms) transform({ add: (t: any) => added.push(t), update: () => {} })
  }
  const hooks: Record<string, ((ev: any) => unknown)[]> = {}
  const agentUpdates: string[] = []
  const rpcHandlers: Record<string, () => Promise<unknown>> = {}
  const sessionMetadata = new Map<string, Record<string, unknown>>()
  const sessionUpdates: any[] = []
  const ctx: any = {
    location: { directory: TEST_ROOT },
    options,
    rpc: {
      register: async (_definition: unknown, handlers: typeof rpcHandlers) => {
        Object.assign(rpcHandlers, handlers)
        return { events: { emit: async () => {} } }
      },
    },
    agent: {
      get: async () => {
        throw new Error("Agent not found")
      },
      transform: async (cb: (e: any) => void) => {
        cb({
          update: (id: string, fn: (a: any) => void) => {
            agentUpdates.push(id)
            fn({ id })
          },
        })
      },
    },
    tool: {
      transform: async (cb: (e: any) => void) => {
        toolTransforms.push(cb)
        rebuildTools()
      },
      reload: async () => {
        toolReloads++
        rebuildTools()
      },
      hook: async (name: string, cb: (e: any) => unknown) => {
        ;(hooks[name] ??= []).push(cb)
      },
    },
    session: {
      hook: async (name: string, cb: (e: any) => unknown) => {
        ;(hooks[name] ??= []).push(cb)
      },
      create: async () => ({ data: { id: "ses_helper" } }),
      get: async (input?: { sessionID?: string }) => ({
        id: input?.sessionID ?? "ses_helper",
        parentID: null,
        metadata: sessionMetadata.get(input?.sessionID ?? "ses_helper"),
      }),
      update: async (input: { sessionID: string; metadata?: Record<string, unknown> }) => {
        sessionUpdates.push(input)
        if (input.metadata) sessionMetadata.set(input.sessionID, input.metadata)
      },
      context: async () => [],
      prompt: async () => ({ id: "msg_1" }),
      wait: async () => {},
      interrupt: async () => ({ interrupted: true }),
      switchAgent: async () => {},
      switchModel: async () => {},
    },
    generate: { text: async () => ({ text: "{}" }) },
    catalog: { model: { list: async () => ({ data: [] }) } },
    mcp: { list: async () => ({ data: [] }) },
    event: {
      subscribe: async function* () {
        for (const event of events) yield event
      },
    },
  }
  return {
    ctx,
    added,
    hooks,
    agentUpdates,
    rpcHandlers,
    sessionMetadata,
    sessionUpdates,
    toolReloads: () => toolReloads,
  }
}

function useFixtureTranscript() {
  setV2ServiceDependenciesForTest({
    service: { discover: async () => ({ url: "http://127.0.0.1:4096" }), headers: () => undefined },
    make: () => ({
      health: { get: async () => ({ healthy: true, version: "2.4.3", pid: process.pid }) },
      session: { list: async () => ({ data: [], cursor: { next: null } }) },
      message: { list: async () => ({ data: [{ id: "msg_user", type: "user", text: "Remember a test note." }] }) },
    }),
  })
}

beforeEach(() => {
  fs.mkdirSync(TEST_ROOT, { recursive: true })
  process.env.OPENCODE_CODEX_MEMORY_TEST_ROOT = TEST_ROOT
  // Module-singleton DB handle: drop any handle from another test file.
  require("../src/db.js").closeDb()
  fs.mkdirSync(path.join(TEST_ROOT, "memories"), { recursive: true })
  resetPluginOptions()
  resetV2ModuleStateForTest()
  setV2ServiceDependenciesForTest({
    service: { discover: async () => ({ url: "http://127.0.0.1:4096" }), headers: () => undefined },
    make: () => ({
      health: { get: async () => ({ healthy: true, version: "2.0.3", pid: process.pid }) },
      session: {
        list: async () => ({ data: [], cursor: { next: null } }),
        get: async (input?: unknown) => ({
          id: (input as { sessionID?: string } | undefined)?.sessionID ?? "",
          parentID: null,
        }),
        remove: async () => {},
        interrupt: async () => {},
      },
      message: { list: async () => ({ data: [] }) },
    }),
  })
})

afterEach(() => {
  delete process.env.OPENCODE_CODEX_MEMORY_TEST_ROOT
  try {
    fs.rmSync(TEST_ROOT, { recursive: true, force: true })
  } catch {}
  resetPluginOptions()
  resetAgentHealth()
  resetV2ModuleStateForTest()
  require("../src/lifecycle.js").resetPluginLifecycle()
  setV2ServiceDependenciesForTest(null)
  resetV2ShimStateForTest()
  setV2Context(null)
  setPluginInput({ client: undefined } as any)
  resetDiscoveryCacheForTest()
})

describe("v2 setup", () => {
  it("browses only published library items and jumps to a full-text match in a multibyte handbook", async () => {
    const f = fakeCtx({ generate_memories: false, use_memories: false })
    const stop = await setup(f.ctx)
    const rpc = f.rpcHandlers as Record<string, (input: Record<string, unknown>) => Promise<any>>
    const root = path.join(TEST_ROOT, "memories")
    const write = (rel: string, text: string) => {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
      fs.writeFileSync(path.join(root, rel), text)
    }
    try {
      expect(await rpc.listMemory({})).toEqual({ items: [], next: null })
      const handbook = "a".repeat(16 * 1024 - 1) + "📚 quiet needle"
      write("MEMORY.md", handbook)
      write(
        "skills/export/SKILL.md",
        "---\r\nname: export\r\ndescription: Check the timezone.\r\n---\r\n\r\n# Validate exports\r\n\r\nCheck the header.",
      )
      write("skills/export/scripts/example.ts", "internal skill helper")
      write("extensions/codex_import/resources/codex/MEMORY.md", "foreign source")
      write("raw_memories.md", "working file")
      write(
        "rollout_summaries/legacy.md",
        "session_id: ses_old\nupdated_at: yesterday\ncwd: /repo\nusage_count: 1\n\n# Old recap\nSome evidence.",
      )
      const note = await rpc.saveNote({ sessionID: "ses_user", note: "Keep the header row." })
      expect(note.kind).toBe("note")
      const all = await rpc.listMemory({})
      expect(all.items.map((item: any) => item.kind)).toEqual(["handbook", "note", "skill", "recap"])
      expect(all.items[2]).toMatchObject({ title: "Validate exports", excerpt: "Check the timezone." })
      expect(all.items[3]).toMatchObject({ title: "Old recap", sessionID: "ses_old" })
      write(
        "rollout_summaries/current.md",
        "session_id: ses_new\nupdated_at: today\ncwd: /repo\ngit_branch: review\nusage_count: 0\n\n# Current recap\nNew evidence.",
      )
      expect((await rpc.listMemory({ query: "Current recap" })).items[0]).toMatchObject({ excerpt: "New evidence." })
      expect(await rpc.readMemoryItem({ path: "rollout_summaries/current.md" })).toEqual({
        text: "# Current recap\nNew evidence.",
        pages: 1,
      })
      fs.unlinkSync(path.join(root, "rollout_summaries/current.md"))
      expect((await rpc.listMemory({ collection: "note" })).items[0]).toMatchObject({
        path: note.path,
        sessionID: "ses_user",
        title: "Keep the header row.",
      })
      expect(await rpc.readMemoryItem({ path: note.path })).toEqual({ text: "Keep the header row.\n", pages: 1 })
      expect(await rpc.listMemory({ query: "quiet NEEDLE" })).toMatchObject({ items: [{ kind: "handbook", page: 1 }] })
      const first = await rpc.readMemoryItem({ path: "MEMORY.md" })
      const second = await rpc.readMemoryItem({ path: "MEMORY.md", page: 1 })
      expect(first.text + second.text).toBe(handbook)
      expect(first.text).toEndWith("📚")
      for (const rel of [
        "../memory.db",
        ".git/config",
        "raw_memories.md",
        "skills/export/scripts/example.ts",
        "extensions/codex_import/resources/codex/MEMORY.md",
      ])
        await assert.rejects(rpc.readMemoryItem({ path: rel }), /Not a memory library item/)
      if (process.platform !== "win32") {
        fs.symlinkSync(path.join(root, "raw_memories.md"), path.join(root, "rollout_summaries", "linked.md"))
        await assert.rejects(rpc.readMemoryItem({ path: "rollout_summaries/linked.md" }), /symlink/)
        expect((await rpc.listMemory({ collection: "recap" })).items).toHaveLength(1)
      }
      for (let i = 0; i < 15; i++) write(`rollout_summaries/older-${i}.md`, `# Saved recap ${i}`)
      const batch = await rpc.listMemory({ collection: "recap" })
      expect(batch.items).toHaveLength(12)
      const next = await rpc.listMemory({ collection: "recap", offset: batch.next })
      expect(next.next).toBeNull()
      expect(new Set([...batch.items, ...next.items].map((i) => i.path)).size).toBe(16)
      expect(await rpc.listMemory({ query: "no matching material" })).toEqual({ items: [], next: null })
      await assert.rejects(rpc.saveNote({ note: "  " }), /Enter a note/)
    } finally {
      await stop?.()
    }
  })

  it("keeps Markdown in readers but uses compact plain text for library excerpts", async () => {
    const f = fakeCtx({ generate_memories: false, use_memories: false })
    const stop = await setup(f.ctx)
    const rpc = f.rpcHandlers as Record<string, (input: Record<string, unknown>) => Promise<any>>
    const root = path.join(TEST_ROOT, "memories")
    const rel = "rollout_summaries/markdown.md"
    const raw = [
      "session_id: ses_markdown",
      "updated_at: today",
      "cwd: /repo",
      "usage_count: 0",
      "",
      "# Markdown recap",
      "**User request:** Use `bun test` and keep **bold** in `snake_case_name`.",
      '- Read [the guide](https://example.com/a_(b) "title )") and _this_.',
      "",
      "## Details",
      "",
      "**Deep** `needle` stays.",
      "Literal `a*b*c` and foo__bar__baz.",
      "",
    ].join("\n")
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
    fs.writeFileSync(path.join(root, rel), raw)
    try {
      const listing = await rpc.listMemory({ collection: "recap" })
      expect(listing.items).toHaveLength(1)
      expect(listing.items[0].excerpt).toBe(
        "User request: Use bun test and keep bold in snake_case_name. Read the guide and this.",
      )

      const hit = await rpc.listMemory({ query: "deep" })
      expect(hit.items[0].excerpt).toContain("Deep needle stays.")
      expect(hit.items[0].excerpt).not.toContain("**")
      expect(hit.items[0].excerpt).not.toContain("`")

      const linkHit = await rpc.listMemory({ query: "example.com" })
      expect(linkHit.items[0].excerpt).toContain("guide")
      expect(linkHit.items[0].excerpt).toContain("https://example.com/a_(b)")
      const titleHit = await rpc.listMemory({ query: "title )" })
      expect(titleHit.items[0].excerpt).toContain("title )")
      const codeHit = await rpc.listMemory({ query: "a*b*c" })
      expect(codeHit.items[0].excerpt).toContain("a*b*c")
      const identifierHit = await rpc.listMemory({ query: "foo__bar__baz" })
      expect(identifierHit.items[0].excerpt).toContain("foo__bar__baz")

      const document = await rpc.readMemoryItem({ path: rel })
      expect(document.text).toContain("**User request:** Use `bun test`")
      expect(document.text).toContain('- Read [the guide](https://example.com/a_(b) "title )")')

      const note = await rpc.saveNote({ note: "**Saved** `plainly`.\n- Keep _this_ and snake_case_name." })
      expect(note.excerpt).toBe("Saved plainly. Keep this and snake_case_name.")

      const literals = [
        ["`a*b*c # comment *literal*`", "a*b*c # comment *literal*"],
        ["\\*literal\\*", "*literal*"],
        ["\\~", "~"],
        ["\\<https://example.com>", "<https://example.com>"],
        ["[guide](https://example.com/a_(b))", "guide"],
        ['[guide](https://example.com "title )")', "guide"],
        ["foo__bar__baz", "foo__bar__baz"],
        ["```ts\nconst value = `a*b*c`; // # comment\n```", "const value = `a*b*c`; // # comment"],
        [
          "```ts\r\nconst value = `a*b*c`; // # comment\r\n```\r\nAfter **bold**",
          "const value = `a*b*c`; // # comment After bold",
        ],
      ] as const
      for (const [source, expected] of literals) {
        const item = await rpc.saveNote({ note: source })
        expect(item.excerpt).toBe(expected)
      }
    } finally {
      await stop?.()
    }
  })

  it("renders reference labels when definitions are outside the opening passage", async () => {
    const f = fakeCtx({ generate_memories: false, use_memories: false })
    const stop = await setup(f.ctx)
    const rpc = f.rpcHandlers as Record<string, (input: Record<string, unknown>) => Promise<any>>
    const root = path.join(TEST_ROOT, "memories")
    const rel = "rollout_summaries/reference.md"
    const raw = [
      "session_id: ses_reference",
      "updated_at: today",
      "cwd: /repo",
      "usage_count: 0",
      "",
      "# Reference recap",
      "Read [the guide][ref] now.",
      "",
      "[ref]: https://example.com",
      "",
    ].join("\n")
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
    fs.writeFileSync(path.join(root, rel), raw)
    try {
      const listing = await rpc.listMemory({ collection: "recap" })
      expect(listing.items).toHaveLength(1)
      expect(listing.items[0].excerpt).toBe("Read the guide now.")
    } finally {
      await stop?.()
    }
  })

  it("keeps reference definition hits on their own page", async () => {
    const f = fakeCtx({ generate_memories: false, use_memories: false })
    const stop = await setup(f.ctx)
    const rpc = f.rpcHandlers as Record<string, (input: Record<string, unknown>) => Promise<any>>
    const root = path.join(TEST_ROOT, "memories")
    const rel = "rollout_summaries/reference-page.md"
    const pageBytes = 16 * 1024
    const frontmatter = ["session_id: ses_ref_page", "updated_at: today", "cwd: /repo", "usage_count: 0", "", ""].join(
      "\r\n",
    )
    const usage = "Ref [guide][ref]\r\n\r\n"
    const definition = "[ref]: https://example.com\r\n"
    const paddingLength = pageBytes - frontmatter.length - usage.length + 10
    const raw = `${frontmatter}${usage}${"a".repeat(paddingLength)}\r\n\r\n${definition}`
    const usagePage = Math.floor(raw.indexOf("Ref [guide]") / pageBytes)
    const expectedPage = Math.floor(raw.indexOf("example.com") / pageBytes)
    expect(usagePage).toBe(0)
    expect(expectedPage).toBe(1)
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
    fs.writeFileSync(path.join(root, rel), raw)
    try {
      const hit = await rpc.listMemory({ query: "example.com" })
      expect(hit.items).toHaveLength(1)
      expect(hit.items[0].excerpt).toBe("https://example.com")
      expect(hit.items[0].page).toBe(expectedPage)
    } finally {
      await stop?.()
    }
  })

  it("preserves code context and page numbers across library pages", async () => {
    const f = fakeCtx({ generate_memories: false, use_memories: false })
    const stop = await setup(f.ctx)
    const rpc = f.rpcHandlers as Record<string, (input: Record<string, unknown>) => Promise<any>>
    const root = path.join(TEST_ROOT, "memories")
    const rel = "rollout_summaries/cross-page.md"
    const pageBytes = 16 * 1024
    const frontmatter = ["session_id: ses_pages", "updated_at: today", "cwd: /repo", "usage_count: 0", "", ""].join(
      "\r\n",
    )
    const prefixLength = pageBytes - frontmatter.length - 5
    const prefix = `${"a".repeat(prefixLength - 1)}\n`
    const fence = "```ts\r\n"
    const code = "# comment with enough literal context before `a*b*c` *literal*"
    const raw = `${frontmatter}${prefix}${fence}${code}\r\n\`\`\`\r\nAfter **bold**.\r\n`
    const expectedPage = Math.floor(raw.indexOf("a*b*c") / pageBytes)
    expect(expectedPage).toBe(1)
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
    fs.writeFileSync(path.join(root, rel), raw)
    try {
      const hit = await rpc.listMemory({ query: "a*b*c" })
      expect(hit.items).toHaveLength(1)
      const normalized = code
      const index = normalized.indexOf("a*b*c")
      const expected = normalized.slice(Math.max(0, index - 45), index + 100).trim()
      expect(hit.items[0].excerpt).toBe(expected)
      expect(hit.items[0].page).toBe(expectedPage)
    } finally {
      await stop?.()
    }
  })

  it("uses the conversation's workspace for explicit notes; inspecting and searching do not pin a read version", async () => {
    const f = fakeCtx({ version: "v1", dual_write: true, generate_memories: false })
    const stop = await setup(f.ctx)
    const rpc = f.rpcHandlers as Record<string, (input: Record<string, unknown>) => Promise<any>>
    try {
      await rpc.listMemory({ sessionID: "ses_unstamped" })
      const v1 = await rpc.saveNote({ sessionID: "ses_pinned", note: "V1 note" })
      pluginOptions.version = "v2"
      const v2 = await rpc.saveNote({ sessionID: "ses_unstamped", note: "V2 note" })
      await assert.rejects(
        rpc.saveNote({ sessionID: "ses_pinned", expectedVersion: "v2", note: "Wrong version" }),
        /version changed/,
      )
      const global = await rpc.saveNote({ note: "From Home" })
      const root = path.join(TEST_ROOT, "memories_v2")
      expect(fs.readFileSync(path.join(root, global.path), "utf8")).not.toContain("- session:")
      expect((await rpc.listMemory({ sessionID: "ses_pinned" })).items.map((i: any) => i.path)).toEqual([v1.path])
      expect((await rpc.listMemory({})).items.map((i: any) => i.path).sort()).toEqual([v2.path, global.path].sort())
      await assert.rejects(rpc.readMemoryItem({ path: "MEMORY.md" }), /Not a memory library item/)
      await assert.rejects(rpc.readMemoryItem({ path: v1.path }), /no longer in the library/)
      const { libraryRevision } = await rpc.status({})
      const addNote = f.added.find((tool) => tool.name === "memory_add_note")
      await addNote.execute(
        { note: "Remember the keyboard shortcut." },
        { sessionID: "ses_unstamped", messageID: "msg_note", agent: "build" },
      )
      expect((await rpc.status({})).libraryRevision).toBe(libraryRevision + 1)
    } finally {
      await stop?.()
    }
  })

  it("browses V2 without a skills directory or handbook and preserves older skill files in that store", async () => {
    const f = fakeCtx({ version: "v2", dual_write: true, generate_memories: false })
    const stop = await setup(f.ctx)
    const rpc = f.rpcHandlers as Record<string, (input: Record<string, unknown>) => Promise<any>>
    const root = path.join(TEST_ROOT, "memories_v2")
    try {
      expect(await rpc.listMemory({})).toEqual({ items: [], next: null })
      fs.mkdirSync(path.join(root, "rollout_summaries"), { recursive: true })
      fs.writeFileSync(path.join(root, "memory_summary.md"), "v1\n\n## General Tips\n\nKeep exports in UTC.")
      fs.writeFileSync(path.join(root, "MEMORY.md"), "# Obsolete handbook\nNever show this file.")
      fs.writeFileSync(path.join(root, "rollout_summaries", "export.md"), "# Export recap\n")
      const listing = await rpc.listMemory({})
      expect(listing.items.map((item: any) => item.kind)).toEqual(["summary", "recap"])
      expect(listing.items[0].excerpt).toBe("Keep exports in UTC.")
      expect(await rpc.listMemory({ query: "obsolete handbook" })).toEqual({ items: [], next: null })
      expect((await rpc.readMemoryItem({ path: "memory_summary.md" })).text).toStartWith("\n## General Tips")
      expect(fs.existsSync(path.join(root, "skills"))).toBe(false)
      fs.mkdirSync(path.join(root, "skills", "legacy"), { recursive: true })
      fs.writeFileSync(
        path.join(root, "skills", "legacy", "SKILL.md"),
        "# Historical CSV checklist\n\nUse the agreed schema.\n",
      )
      const saved = await rpc.listMemory({ query: "agreed schema" })
      expect(saved.items).toMatchObject([{ kind: "skill", title: "Historical CSV checklist" }])
      expect((await rpc.readMemoryItem({ path: saved.items[0].path })).text).toContain("Use the agreed schema.")
    } finally {
      await stop?.()
    }
  })
  it("uses local tool schemas and depends on the V2 SDK", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(import.meta.dir, "..", "package.json"), "utf8")) as {
      dependencies?: Record<string, string>
      devDependencies?: Record<string, string>
      optionalDependencies?: Record<string, string>
      peerDependencies?: Record<string, string>
      peerDependenciesMeta?: Record<string, { optional?: boolean }>
      exports?: Record<string, { import?: string }>
    }
    expect(pkg.dependencies?.["@opencode-ai/plugin"]).toBeUndefined()
    expect(pkg.dependencies?.zod).toBeDefined()
    const sdk = pkg.dependencies?.["@opencode/plugin"]
    expect(sdk).toMatch(/^2\.\d+\.\d+$/)
    expect(pkg.dependencies?.["@opencode/client"]).toBe(sdk)
    expect(pkg.devDependencies?.["@opencode/theme"]).toBe(sdk)
    expect(pkg.peerDependencies?.["@opencode/plugin"]).toBeUndefined()
    expect(pkg.exports?.["."]?.import).toBe("./dist/src/index.js")
    expect(pkg.exports?.["./server"]?.import).toBe("./dist/src/index.js")
    expect(pkg.exports?.["./v2"]?.import).toBe("./dist/src/v2/index.js")
    expect(pkg.exports?.["./tui"]?.import).toBe("./dist/src/tui.js")
  })

  /**
   * Regression guard for the shipped 0.9.5: zod was an optional peer, and the
   * plugin cache (`~/.cache/opencode/packages/<spec>/`, a bare `npm install`)
   * never installs optional peers. `dist/src/v2/tools.js` imported Zod directly,
   * so V2 setup died with ERR_MODULE_NOT_FOUND. Every bare specifier the
   * shipped runtime graph imports must be a declared dependency (or a Node
   * builtin carried by the host runtime).
   */
  it("declares every bare specifier the runtime graph imports", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(import.meta.dir, "..", "package.json"), "utf8")) as {
      dependencies?: Record<string, string>
      peerDependencies?: Record<string, string>
    }
    const transpilers = {
      ts: new Bun.Transpiler({ loader: "ts" }),
      // Classic JSX avoids injecting a synthetic JSX runtime into the import scan.
      tsx: new Bun.Transpiler({ loader: "tsx", tsconfig: { compilerOptions: { jsx: "react" } } }),
    }
    const scanner = new Bun.Transpiler({ loader: "js" })
    const { builtinModules } = require("node:module") as { builtinModules: string[] }
    const builtins = new Set([...builtinModules, ...builtinModules.map((m) => `node:${m}`)])

    // Only shipped sources: src/** and tools/** compile into dist/ and load in
    // the plugin cache. Erase types first: type-only SDK imports need not be
    // installed at runtime. Parse emitted imports instead of matching strings.
    const bare = new Set<string>()
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) {
          walk(full)
          continue
        }
        if (!/\.tsx?$/.test(entry.name)) continue
        const transpiler = entry.name.endsWith(".tsx") ? transpilers.tsx : transpilers.ts
        const emitted = transpiler.transformSync(fs.readFileSync(full, "utf8"))
        for (const ref of scanner.scanImports(emitted)) bare.add(ref.path)
      }
    }
    for (const root of ["src", "tools"]) walk(path.join(import.meta.dir, "..", root))
    for (const entry of ["server.js", "tui.js"]) {
      const source = fs.readFileSync(path.join(import.meta.dir, "..", entry), "utf8")
      for (const ref of scanner.scanImports(source)) bare.add(ref.path)
    }

    // These exact specifiers are supplied by the V2 host. An arbitrary optional
    // peer (the 0.9.5 failure) or optional dependency cannot satisfy this guard.
    // OpenTUI and Solid are supplied by the V2 host; @opencode/plugin is a
    // regular dependency because every part imports it directly.
    const hostProvided = new Set(["@opentui/solid", "solid-js"])
    const packageName = (spec: string): string => {
      const parts = spec.split("/")
      return spec.startsWith("@") ? `${parts[0]}/${parts[1]}` : parts[0]!
    }
    const runtimePackages = [
      ...new Set(
        [...bare]
          .filter(
            (spec) =>
              !spec.startsWith(".") && !spec.startsWith("file:") && !builtins.has(spec) && !hostProvided.has(spec),
          )
          .map(packageName),
      ),
    ]
    const missing = (dependencies: Record<string, string> = {}) =>
      runtimePackages.filter((name) => !(name in dependencies))

    expect(missing(pkg.dependencies)).toEqual([])
    for (const name of runtimePackages) {
      const dependencies = { ...pkg.dependencies }
      delete dependencies[name]
      expect(missing(dependencies)).toContain(name)
    }
    for (const spec of [...bare].filter((spec) => hostProvided.has(spec))) {
      expect(pkg.peerDependencies?.[packageName(spec)]).toBeDefined()
    }
  }, 30_000)

  it("serves read-only status with effective options without starting memory jobs", async () => {
    const f = fakeCtx({
      generate_memories: false,
      extract_model: "github-copilot/auto, foundry-local/gpt-5.6-luna",
      consolidation_model: "foundry-local/gpt-5.6-luna",
      codex_interop: { import: true },
    })
    const cleanup = await setup(f.ctx)
    const snapshot = parseMemoryStatus(await f.rpcHandlers.status())
    expect(snapshot).toMatchObject({
      activity: "read_only",
      // OpenCode 2 keeps backup-model chains.
      extractModel: "github-copilot/auto, foundry-local/gpt-5.6-luna",
      consolidationModel: "foundry-local/gpt-5.6-luna",
      codexImport: true,
      lastSuccessAt: null,
      warnings: [],
    })
    expect(new MemoryStore().phase2JobSnapshot()).toBeNull()
    expect(new MemoryStore().stage1JobSnapshot().by_status).toEqual({})
    await cleanup?.()
  })

  it("reports durable consolidation state and never labels a failure timestamp as success", async () => {
    const f = fakeCtx()
    const cleanup = await setup(f.ctx)
    const store = new MemoryStore()
    const first = store.claimGlobalPhase2Job()
    if (first.type !== "claimed") throw new Error("expected claim")
    // A running row this process is not executing is a foreign/orphaned
    // lease, not "consolidating" — it surfaces as a warning instead.
    const leased = parseMemoryStatus(await f.rpcHandlers.status())
    expect(leased.activity).toBe("error")
    expect(leased.warnings.some((w) => w.startsWith("Consolidation lease held by another process"))).toBe(true)
    expect(isMemoryRunning(leased)).toBe(true)
    expect(memoryMessages(leased, Date.now())[0]).toMatchObject({ title: "Waiting for consolidation" })
    const retry = f.added.find((t) => t.name === "memory_retry")
    const ctx = { sessionID: "ses_lease", messageID: "msg_lease", agent: "build" }
    expect((await retry.execute({ phase: "extraction" }, ctx)).content).toContain("already running")
    openDb().prepare("UPDATE memory_jobs SET lease_until=1 WHERE kind='memory_consolidate_global'").run()
    const expired = parseMemoryStatus(await f.rpcHandlers.status())
    expect(isMemoryRunning(expired)).toBe(false)
    expect(memoryMessages(expired, Date.now())[0]?.title).toBe("Idle")
    store.markPhase2Succeeded(first.ownershipToken, [])
    const success = parseMemoryStatus(await f.rpcHandlers.status())
    expect(success.activity).toBe("idle")
    expect(success.lastSuccessAt).toBeGreaterThan(0)
    require("../src/db.js")
      .openDb()
      .prepare("UPDATE memory_jobs SET finished_at=1 WHERE kind='memory_consolidate_global'")
      .run()
    const next = store.claimGlobalPhase2Job()
    if (next.type !== "claimed") throw new Error("expected retry claim")
    store.markPhase2Failed(next.ownershipToken, "test failure")
    const failed = parseMemoryStatus(await f.rpcHandlers.status())
    expect(failed.activity).toBe("retrying")
    expect(failed.retryAt).toBeGreaterThan(Date.now())
    expect(failed.lastSuccessAt).toBeNull()
    expect(failed.warnings.length).toBeGreaterThan(0)
    expect(memoryMessages(failed, Date.now())[0]).toMatchObject({
      title: "Consolidation waiting to retry",
      warning: false,
    })
    await cleanup?.()
  })

  it("exposes readiness diagnostics over RPC and accepts older status payloads", async () => {
    const f = fakeCtx({ generate_memories: false, dual_write: true })
    const cleanup = await setup(f.ctx)
    try {
      const snapshot = parseMemoryStatus(await f.rpcHandlers.status())
      expect(snapshot).toMatchObject({ v2Ready: false, v2SummaryBytes: null, v2InjectedSummaryBytes: null })
      expect(snapshot.v2NotReadyReason).toContain("ENOENT")
      const legacy = structuredClone(snapshot)
      delete legacy.v2NotReadyReason
      delete legacy.v2SummaryBytes
      delete legacy.v2InjectedSummaryBytes
      delete legacy.notices
      expect(parseMemoryStatus(legacy)).toEqual(legacy)
      for (const patch of [
        { v2NotReadyReason: 42 },
        { v2SummaryBytes: -1 },
        { v2SummaryBytes: 1.5 },
        { v2SummaryBytes: "100" },
        { v2InjectedSummaryBytes: -1 },
        { v2InjectedSummaryBytes: 1.5 },
        { v2InjectedSummaryBytes: "100" },
        { v2InjectedSummaryBytes: 10000 },
        { notices: [{ kind: "unknown" }] },
        { notices: [{ kind: "extraction_retry", retryAt: "tomorrow" }] },
      ]) {
        expect(() => parseMemoryStatus({ ...snapshot, ...patch })).toThrow("invalid memory status payload")
      }
      const dir = path.join(TEST_ROOT, "memories_v2")
      fs.mkdirSync(dir, { recursive: true })
      const summary = "v1\n\n## User Profile\n\n## User preferences\n\n## General Tips\n\n## What's in Memory\n"
      fs.writeFileSync(path.join(dir, "memory_summary.md"), summary)
      expect(parseMemoryStatus(await f.rpcHandlers.status())).toMatchObject({
        v2Ready: false,
        v2SummaryBytes: Buffer.byteLength(summary),
        v2InjectedSummaryBytes: Buffer.byteLength(summary.trim()),
        v2NotReadyReason: "insufficient consolidated threads: 0 < 20",
      })
      fs.writeFileSync(path.join(dir, "memory_summary.md"), summary + "ö".repeat(6000))
      const oversized = parseMemoryStatus(await f.rpcHandlers.status())
      expect(oversized.v2SummaryBytes).toBeGreaterThan(10000)
      expect(oversized.v2InjectedSummaryBytes!).toBeLessThan(10000)
      expect(oversized.v2NotReadyReason).toBe("insufficient consolidated threads: 0 < 20")
      expect(fs.existsSync(path.join(TEST_ROOT, "memory_v2.db"))).toBe(false)
    } finally {
      await cleanup?.()
    }
  })

  it("serves the memory panel controls: option toggles, session mode, and consolidate-now", async () => {
    const f = fakeCtx({ generate_memories: false })
    const cleanup = await setup(f.ctx)
    const handlers = f.rpcHandlers as Record<string, (input?: unknown) => Promise<any>>

    expect(parseMemoryStatus(await handlers.status()).useMemories).toBe(true)
    expect(await handlers.setOption({ key: "use_memories", value: false })).toEqual({ ok: true })
    expect(parseMemoryStatus(await handlers.status()).useMemories).toBe(false)
    // Read path honours the runtime toggle.
    const ev: any = { sessionID: "ses_ctl", system: [], messages: [] }
    for (const h of f.hooks["context"]) await h(ev)
    expect(ev.system).toEqual([])
    // Unknown keys and non-boolean values are refused.
    expect(await handlers.setOption({ key: "extract_model", value: true })).toEqual({ ok: false })
    expect(await handlers.setOption({ key: "use_memories", value: "yes" })).toEqual({ ok: false })

    expect(parseMemoryStatus(await handlers.status({ sessionID: "ses_ctl" })).sessionMode).toBeNull()
    expect(await handlers.setSessionMode({ sessionID: "ses_ctl", mode: "disabled" })).toEqual({ ok: true })
    expect(parseMemoryStatus(await handlers.status({ sessionID: "ses_ctl" })).sessionMode).toBe("disabled")
    expect(new MemoryStore().getMemoryMode("ses_ctl")).toBe("disabled")
    expect(await handlers.setSessionMode({ sessionID: "ses_ctl", mode: "polluted" })).toEqual({ ok: false })

    expect(await handlers.retryFailed({ phase: "extraction" })).toMatchObject({ ok: false })
    expect(await handlers.consolidateNow()).toEqual({
      status: "blocked",
      message: "Turn on Learn from sessions first.",
    })
    await waitForV2BackgroundTasks()
    expect(new MemoryStore().phase2JobSnapshot()).toBeNull()
    await cleanup?.()
  })

  it("distinguishes late extraction after successful consolidation from extraction retries", async () => {
    const f = fakeCtx()
    const cleanup = await setup(f.ctx)
    try {
      const store = new MemoryStore()
      const extract = (id: string) => {
        const output = {
          session_id: id,
          source_updated_at: Date.now(),
          raw_memory: "Remember the project convention.",
          rollout_summary: "Project convention",
          rollout_slug: id,
          generated_at: Date.now(),
        }
        const [claim] = store.claimStage1Jobs([{ id, updated_at: output.source_updated_at }])
        store.markStage1Succeeded(id, claim!.ownershipToken, output)
        return output
      }
      const selected = extract("ses_selected")
      const claim = store.claimGlobalPhase2Job()
      if (claim.type !== "claimed") throw new Error(claim.type)
      extract("ses_during_consolidation")
      store.markPhase2Succeeded(claim.ownershipToken, [selected])
      const finished = store.phase2JobSnapshot()!.success_finished_at! * 1000
      extract("ses_after_consolidation")

      const before = openDb().query("SELECT * FROM memory_jobs ORDER BY kind, job_key").all()
      const queued = parseMemoryStatus(await f.rpcHandlers.status())
      expect(queued).toMatchObject({ activity: "idle", lastSuccessAt: finished, retryAt: null, warnings: [] })
      expect(memoryMessages(queued, Date.now())[0]).toMatchObject({ title: "Consolidation queued" })
      expect(queued.pipelines).toEqual([
        {
          version: "v1",
          stage1Count: 3,
          extracting: 0,
          phase2Status: "pending",
          lastError: null,
          phase2CooldownUntil: finished + PHASE2_COOLDOWN_MS,
          phase1RetryAt: null,
          phase2RetryAt: null,
        },
      ])
      expect(openDb().query("SELECT * FROM memory_jobs ORDER BY kind, job_key").all()).toEqual(before)
      expect(store.claimGlobalPhase2Job()).toEqual({ type: "skipped_cooldown" })

      const [failed] = store.claimStage1Jobs([{ id: "ses_failed", updated_at: Date.now() }])
      store.markStage1Failed(failed!.sessionId, failed!.ownershipToken, new Error("Model unavailable: xai/grok-4.7"))
      const retrying = parseMemoryStatus(await f.rpcHandlers.status())
      expect(retrying).toMatchObject({ activity: "retrying", lastSuccessAt: finished })
      expect(retrying.retryAt).toBeGreaterThan(Date.now())
      expect(retrying.pipelines[0]).toMatchObject({
        phase2Status: "pending",
        lastError: null,
        phase2CooldownUntil: finished + PHASE2_COOLDOWN_MS,
        phase1RetryAt: retrying.retryAt,
        phase2RetryAt: null,
      })
      expect(retrying.warnings).toEqual(["v1: Extraction retry (1 job): Model unavailable: xai/grok-4.7"])
      expect(memoryMessages(retrying, Date.now())[0]).toMatchObject({
        title: "Extraction failed",
        description: expect.stringContaining("extract_model"),
        help: "models",
      })
      const invalid = structuredClone(retrying) as any
      invalid.pipelines[0].phase2CooldownUntil = "tomorrow"
      expect(() => parseMemoryStatus(invalid)).toThrow("invalid memory status payload")

      openDb()
        .prepare("UPDATE memory_jobs SET finished_at=? WHERE kind='memory_consolidate_global'")
        .run(Math.floor((Date.now() - PHASE2_COOLDOWN_MS) / 1000) - 1)
      expect(parseMemoryStatus(await f.rpcHandlers.status()).pipelines[0]!.phase2CooldownUntil).toBeNull()
    } finally {
      await cleanup?.()
    }
  })

  it("shows a provider block only while the whole configured extraction chain is backed off", async () => {
    const f = fakeCtx({ extract_model: "test/limited", consolidation_model: "test/terra" })
    const cleanup = await setup(f.ctx)
    try {
      const store = new MemoryStore()
      const [claim] = store.claimStage1Jobs([{ id: "ses_budget", updated_at: Date.now() }])
      store.markStage1Failed(
        claim!.sessionId,
        claim!.ownershipToken,
        'prompt failed: {"message":"API budget exhausted.","statusCode":402}',
      )

      const now = Date.now()
      noteProviderCapacityExhausted("phase1", "test/limited", now)
      const blocked = parseMemoryStatus(await f.rpcHandlers.status())
      expect(blocked).toMatchObject({ activity: "retrying", retryAt: now + PROVIDER_CAPACITY_BACKOFF_MS })
      expect(memoryMessages(blocked, now)[0]).toMatchObject({
        title: "Waiting for background models",
        description: expect.stringContaining("All configured extraction models"),
        help: "backup",
        warning: true,
      })
      expect(blocked.notices?.some((notice) => notice.retryPhase === "extraction")).toBe(false)

      pluginOptions.extract_model = "test/limited, test/luna"
      const available = parseMemoryStatus(await f.rpcHandlers.status())
      expect(available).toMatchObject({ activity: "idle", retryAt: null, warnings: [] })
      const messages = memoryMessages(available, now)
      expect(messages.map((message) => message.title)).toEqual(["Idle", "Pending retries"])
      expect(messages[1]).toMatchObject({ retryPhases: ["extraction"], background: true })
      expect(messages[1]?.help).toBeUndefined()
      expect(messages[1]?.details?.map(noticeDetail).join("\n")).toContain("Earlier provider error")

      // Reproduce the screenshot after the delay expired: only a recent conversation
      // is pending, while a different conversation has already produced a recap.
      pluginOptions.extract_model = "test/limited"
      noteProviderCapacityExhausted("phase1", "test/limited", now - PROVIDER_CAPACITY_BACKOFF_MS)
      openDb().prepare("UPDATE memory_jobs SET retry_at=1 WHERE job_key='ses_budget'").run()
      const expired = parseMemoryStatus(await f.rpcHandlers.status())
      const recovered = memoryMessages(
        {
          ...expired,
          extractionQueue: { ready: 0, waitingForIdle: 1, unavailable: 10 },
          manualRetry: { phase: "extraction", state: "completed", message: "Saved 1 recap for consolidation." },
        },
        now,
      )
      expect(expired.activity).toBe("idle")
      expect(recovered.map((message) => message.title)).toEqual(["Idle", "Pending retries"])
      expect(recovered[1]?.retryBlockedReason).toContain("1 waiting to go idle")
      expect(recovered[1]?.details?.[0]?.failedAt).toEqual(expect.any(Number))
    } finally {
      resetRateLimitForTest()
      await cleanup?.()
    }
  })

  it("keeps an earlier consolidation quota error in diagnostics when the configured model changes", async () => {
    const f = fakeCtx({ consolidation_model: "test/limited" })
    const cleanup = await setup(f.ctx)
    try {
      const store = new MemoryStore()
      const claim = store.claimGlobalPhase2Job()
      if (claim.type !== "claimed") throw new Error(claim.type)
      store.markPhase2Failed(claim.ownershipToken, "API budget exhausted.")
      const now = Date.now()
      noteProviderCapacityExhausted("phase2", "test/limited", now)
      const blocked = parseMemoryStatus(await f.rpcHandlers.status())
      expect(memoryMessages(blocked, now)[0]?.description).toContain("All configured consolidation models")

      pluginOptions.consolidation_model = "test/terra"
      const available = parseMemoryStatus(await f.rpcHandlers.status())
      expect(available).toMatchObject({ activity: "idle", retryAt: null, warnings: [] })
      expect(memoryMessages(available, now).map((message) => message.title)).toEqual(["Idle", "Pending retries"])
      expect(diagnosticRows(available, now)).toContainEqual({
        label: "V1 earlier provider error",
        value: "API budget exhausted.",
        tone: "muted",
      })
    } finally {
      resetRateLimitForTest()
      await cleanup?.()
    }
  })

  it("calls a queue-gated retry waiting instead of failed", async () => {
    const f = fakeCtx()
    const cleanup = await setup(f.ctx)
    try {
      const store = new MemoryStore()
      const [claim] = store.claimStage1Jobs([{ id: "ses_waiting", updated_at: Date.now() }])
      store.markStage1Failed(claim!.sessionId, claim!.ownershipToken, "temporary failure")
      openDb().prepare("UPDATE memory_jobs SET retry_at=1 WHERE job_key=?").run(claim!.sessionId)

      const snapshot = parseMemoryStatus(await f.rpcHandlers.status())
      const message = memoryMessages(
        { ...snapshot, extractionQueue: { ready: 0, waitingForIdle: 1, unavailable: 0 } },
        Date.now(),
      )[0]
      expect(message).toMatchObject({
        title: "Extraction waiting to retry",
        retryPhases: ["extraction"],
      })
      expect(message.warning).toBe(false)
      expect(message.retryBlockedReason).toContain("0 ready to retry")
    } finally {
      await cleanup?.()
    }
  })

  it("keeps an affected conversation available even when due jobs fill recent errors", async () => {
    const f = fakeCtx({ dual_write: true })
    const cleanup = await setup(f.ctx)
    try {
      const sessionID = "ses_exhausted"
      const value = "replace-me-in-test"
      const error = `prompt failed: ${JSON.stringify({ message: "example", statusCode: 404, api_key: value })}`
      for (const version of ["v1", "v2"] as const) {
        withMemoryVersion(version, () => {
          const store = new MemoryStore()
          const [claim] = store.claimStage1Jobs([{ id: sessionID, updated_at: Date.now() }])
          openDb().prepare("UPDATE memory_jobs SET retry_remaining=1 WHERE job_key=?").run(sessionID)
          store.markStage1Failed(claim!.sessionId, claim!.ownershipToken, error)
          for (let i = 0; i < 5; i++) {
            const [waiting] = store.claimStage1Jobs([{ id: `ses_due_${i}`, updated_at: Date.now() }])
            store.markStage1Failed(waiting!.sessionId, waiting!.ownershipToken, "temporary failure")
          }
          openDb().prepare("UPDATE memory_jobs SET retry_at=1 WHERE job_key LIKE 'ses_due_%'").run()
          expect(store.stage1JobSnapshot().recent_errors.every((entry) => entry.failure_class === "due")).toBe(true)
        })
      }
      const snapshot = parseMemoryStatus(await f.rpcHandlers.status())
      const messages = memoryMessages(snapshot, Date.now())
      expect(messages.map((message) => message.title)).toEqual([
        "Learning stopped for some sessions",
        "Extraction can retry",
      ])
      expect(messages[0]).toMatchObject({
        description: expect.stringContaining("HTTP 404"),
        help: "models",
        retryPhases: ["extraction"],
        details: [
          { kind: "extraction_exhausted", version: "v1", sessionID },
          { kind: "extraction_exhausted", version: "v2", sessionID },
        ],
      })
      expect(JSON.stringify(snapshot)).not.toContain(value)
      expect(messages[0]?.details?.[0]?.detail).toContain("[REDACTED]")
      expect(messages[1]?.retryPhases).toEqual([])
      const now = Date.now()
      const leased = {
        ...snapshot,
        extractionQueue: { ready: 1, waitingForIdle: 0, unavailable: 0 },
        pipelines: snapshot.pipelines.map((pipeline) => ({
          ...pipeline,
          phase2Status: "running" as const,
          phase2LeaseUntil: now + 1000,
        })),
      }
      expect(memoryMessages(leased, now)[0]).toMatchObject({
        title: "Learning stopped for some sessions",
        description: expect.stringContaining(
          "A model request returned HTTP 404. Check extract_model and its provider in OpenCode.",
        ),
        help: "models",
        retryPhases: ["extraction"],
        retryBlockedReason: "A background memory update is running. You can retry when it finishes.",
      })
      expect(memoryMessages(leased, now + 1000)[0]).toMatchObject({
        description: expect.stringContaining("No new message is needed."),
        retryBlockedReason: undefined,
      })
      delete snapshot.manualRetry
      expect(memoryMessages(snapshot, Date.now(), sessionID)[0]).toMatchObject({
        description: expect.stringContaining("this conversation"),
        affectedSessionID: undefined,
      })
      pluginOptions.generate_memories = false
      expect(memoryMessages(parseMemoryStatus(await f.rpcHandlers.status()), Date.now()).map((m) => m.title)).toEqual([
        "Learning paused",
      ])
    } finally {
      await cleanup?.()
    }
  })

  it.each(["JSON Parse error: Expected '}'", "extraction response contained incomplete JSON"])(
    "explains a failed recap in the panel and memory_inspect: %s",
    async (error) => {
      const f = fakeCtx()
      const cleanup = await setup(f.ctx)
      try {
        const store = new MemoryStore()
        const [claim] = store.claimStage1Jobs([{ id: "ses_bad_recap", updated_at: Date.now() }])
        openDb().prepare("UPDATE memory_jobs SET retry_remaining=1 WHERE job_key=?").run(claim!.sessionId)
        store.markStage1Failed(claim!.sessionId, claim!.ownershipToken, error)

        const explanation =
          "The background model returned an incomplete or invalid memory recap. The conversation is intact."
        const status = parseMemoryStatus(await f.rpcHandlers.status())
        expect(memoryMessages(status, Date.now())[0]).toMatchObject({
          description: expect.stringContaining(explanation),
          retryPhases: ["extraction"],
          affectedSessionID: claim!.sessionId,
        })
        const inspect = f.added.find((tool) => tool.name === "memory_inspect")
        const result = await inspect.execute({}, { sessionID: claim!.sessionId })
        expect(result.content).toContain(explanation)
        expect(result.content).toContain("No extraction retries are ready.")
      } finally {
        await cleanup?.()
      }
    },
  )

  it.each(["panel", "tool"])("retries a bounded batch with current models from the %s", async (origin) => {
    const dualWrite = origin === "panel"
    const f = fakeCtx({ extract_model: "test/old-model", max_rollouts_per_startup: 1, dual_write: dualWrite })
    const handlers = f.rpcHandlers as Record<string, (input?: unknown) => Promise<any>>
    const idleTime = Date.now() - 7 * 60 * 60_000
    const sessions = [
      { id: "ses_new", updated: idleTime + 500 },
      { id: "ses_excluded", updated: idleTime + 400 },
      { id: "ses_recent", updated: Date.now() },
      { id: "ses_old", updated: Date.now() - 12 * 86_400_000 },
      { id: "ses_quota", updated: idleTime + 300 },
      { id: "ses_exhausted", updated: idleTime + 200 },
      { id: "ses_other_failed", updated: idleTime + 100 },
    ]
    f.ctx.session.list = async () => sessions.map(({ id, updated }) => ({ id, time: { updated } }))
    const generate = Promise.withResolvers<void>()
    const models: unknown[] = []
    f.ctx.generate.text = async (input: { model: unknown }) => {
      models.push(input.model)
      await generate.promise
      return {
        text: JSON.stringify({ raw_memory: "A durable note.", rollout_summary: "A note.", rollout_slug: "note" }),
      }
    }
    setV2ServiceDependenciesForTest({
      service: { discover: async () => ({ url: "http://127.0.0.1:4096" }), headers: () => undefined },
      make: () => ({
        health: { get: async () => ({ healthy: true, version: "2.4.3", pid: process.pid }) },
        session: { list: async () => ({ data: [], cursor: { next: null } }) },
        message: { list: async () => ({ data: [{ id: "msg_user", type: "user", text: "Remember this test note." }] }) },
      }),
    })
    const cleanup = await setup(f.ctx)
    try {
      const store = new MemoryStore()
      const versions = dualWrite ? (["v1", "v2"] as const) : (["v1"] as const)
      const failedAt = Math.floor(Date.now() / 1000) - 60
      for (const version of versions)
        withMemoryVersion(version, () => {
          const writer = new MemoryStore()
          for (const { id, updated } of sessions.filter((session) => session.id !== "ses_new")) {
            const [claim] = writer.claimStage1Jobs([{ id, updated_at: updated }])
            openDb().prepare("UPDATE memory_jobs SET retry_remaining=1 WHERE job_key=?").run(id)
            const error = id === "ses_quota" ? "429 Too many requests" : "Model unavailable: test/old-model"
            writer.markStage1Failed(id, claim!.ownershipToken, error)
          }
          openDb()
            .prepare("UPDATE memory_jobs SET finished_at=? WHERE status='failed' AND job_key!='ses_old'")
            .run(failedAt)
          openDb()
            .prepare("UPDATE memory_jobs SET finished_at=? WHERE job_key='ses_old'")
            .run(failedAt - 12 * 86_400)
        })
      store.markPolluted("ses_excluded")
      const ctx = { sessionID: "ses_recovery", messageID: "msg_recovery", agent: "build" }
      const inspect = f.added.find((t) => t.name === "memory_inspect")
      const retry = f.added.find((t) => t.name === "memory_retry")
      const before = await inspect.execute({}, ctx)
      expect(before.content).toContain('memory_retry({"phase":"extraction"})')
      expect(before.content).toContain("Check extract_model")
      expect(before.metadata.recovery.retryable_phases).toEqual(["extraction"])

      pluginOptions.extract_model = "test/current-model"
      const toolCompletion = origin === "tool" ? retry.execute({ phase: "extraction" }, ctx) : undefined
      if (origin === "panel") expect(await handlers.retryFailed({ phase: "extraction" })).toEqual({ ok: true })
      expect(parseMemoryStatus(await handlers.status()).manualRetry).toMatchObject({
        phase: "extraction",
        state: "running",
      })
      expect(await handlers.retryFailed({ phase: "extraction" })).toMatchObject({ ok: false })
      const blocked = await retry.execute({ phase: "consolidation" }, ctx)
      expect(blocked.metadata.retry).toMatchObject({ phase: "consolidation", state: "blocked" })
      expect(await handlers.resetMemory({ confirm: true })).toMatchObject({ ok: false })
      generate.resolve()
      await waitForV2BackgroundTasks()

      expect(models).toEqual(versions.map(() => ({ providerID: "test", id: "current-model", variant: "low" })))
      expect(store.stage1Outputs().map((output) => output.session_id)).toEqual(["ses_exhausted"])
      expect(store.phase2JobSnapshot()?.status).toBe("pending")
      expect(store.stage1JobSnapshot().by_status).toEqual({ done: 1, failed: 4, pending: 1 })
      const snapshot = parseMemoryStatus(await handlers.status())
      const result = snapshot.manualRetry
      expect(result).toMatchObject({
        state: "completed",
        conversationsProcessed: 1,
        message: expect.stringContaining(dualWrite ? "Saved 2 recaps" : "Saved 1 recap"),
      })
      expect(memoryRetryStatus(0)).toEqual(result ?? null)
      expect(snapshot.extractionBacklog).toEqual({ historical: true, count: 2 })
      const history = memoryMessages(snapshot, Date.now()).find(
        (message) => message.title === "Earlier extraction failures",
      )
      expect(history?.warning).toBeUndefined()
      expect(history?.description).not.toContain("Check extract_model")
      expect(history?.details?.map(noticeDetail).join("\n")).toContain(new Date(failedAt * 1000).toLocaleString())
      expect(retryActionLabel("extraction", snapshot)).toBe("Retry next batch")
      if (toolCompletion) expect((await toolCompletion).metadata.retry).toEqual(result)
      expect((await inspect.execute({}, ctx)).metadata.recovery.latest_retry).toEqual(result)

      const [fresh] = store.claimStage1Jobs([{ id: "ses_fresh_failure", updated_at: idleTime }])
      openDb().prepare("UPDATE memory_jobs SET retry_remaining=1 WHERE job_key=?").run(fresh!.sessionId)
      store.markStage1Failed(fresh!.sessionId, fresh!.ownershipToken, "Model unavailable: test/current-model")
      const freshStatus = parseMemoryStatus(await handlers.status())
      expect(freshStatus.extractionBacklog).toEqual({ historical: false, count: 3 })
      expect(memoryMessages(freshStatus, Date.now())[0]).toMatchObject({
        title: "Learning stopped for some sessions",
        warning: true,
        help: "models",
      })
    } finally {
      generate.resolve()
      await cleanup?.()
    }
  })

  it("reports retries from the active shadow writer, not an inactive memory version", async () => {
    const f = fakeCtx({ dual_write: true })
    const cleanup = await setup(f.ctx)
    try {
      const baseline = parseMemoryStatus(await f.rpcHandlers.status())
      const v2 = withMemoryVersion("v2", () => new MemoryStore())
      const [claim] = v2.claimStage1Jobs([{ id: "ses_shadow", updated_at: Date.now() }])
      v2.markStage1Failed(claim!.sessionId, claim!.ownershipToken, new Error("Model unavailable"))
      const active = parseMemoryStatus(await f.rpcHandlers.status())
      expect(active.activity).toBe("retrying")
      expect(active.pipelines.find((pipeline) => pipeline.version === "v2")!.phase1RetryAt).toBe(active.retryAt)
      expect(active.warnings).toEqual([...baseline.warnings, "v2: Extraction retry (1 job): Model unavailable"])

      pluginOptions.dual_write = false
      const inactive = parseMemoryStatus(await f.rpcHandlers.status())
      expect(inactive).toMatchObject({ activity: baseline.activity, retryAt: null, warnings: baseline.warnings })
    } finally {
      await cleanup?.()
    }
  })

  it.each(["panel", "ACP"])("retries all eligible conversations once per writer from %s", async (origin) => {
    const f = fakeCtx({ dual_write: true, max_rollouts_per_startup: 1, extract_model: "test/extract" })
    const handlers = f.rpcHandlers as Record<string, (input?: unknown) => Promise<any>>
    const idle = Date.now() - 7 * 3600_000
    const sessions = [
      { id: "ses_blocked", updated_at: idle + 300 },
      { id: "ses_second", updated_at: idle + 200 },
      { id: "ses_third", updated_at: idle + 100 },
      { id: "ses_active", updated_at: Date.now() },
      { id: "ses_old", updated_at: idle - 12 * 86_400_000 },
      { id: "ses_disabled", updated_at: idle },
    ]
    f.ctx.session.list = async () => sessions.map(({ id, updated_at }) => ({ id, time: { updated: updated_at } }))
    const calls: string[] = []
    f.ctx.generate.text = async ({ prompt }: { prompt: string }) => {
      const id = sessions.find(({ id }) => prompt.includes(`session_id: ${id}`))?.id
      if (!id) throw new Error("Missing fixture session")
      calls.push(id)
      if (id === "ses_blocked") throw new Error("Model unavailable: test/extract")
      return { text: JSON.stringify({ raw_memory: "Note.", rollout_summary: "Recap.", rollout_slug: "recap" }) }
    }
    useFixtureTranscript()
    const cleanup = await setup(f.ctx)
    try {
      for (const version of ["v1", "v2"] as const)
        withMemoryVersion(version, () => {
          const store = new MemoryStore()
          for (const session of sessions) {
            const [claim] = store.claimStage1Jobs([session])
            openDb().prepare("UPDATE memory_jobs SET retry_remaining=1 WHERE job_key=?").run(session.id)
            store.markStage1Failed(session.id, claim!.ownershipToken, "Model unavailable: test/old")
          }
          store.setMemoryMode("ses_disabled", "disabled")
        })
      const ctx = { sessionID: "ses_control", messageID: "msg_control", agent: "build" }
      const inspect = f.added.find((tool) => tool.name === "memory_inspect")
      const retry = f.added.find((tool) => tool.name === "memory_retry")
      const first = await inspect.execute({}, ctx)
      expect(first.content).toContain('memory_retry({"phase":"extraction","all":true})')
      const queue = { ready: 3, waitingForIdle: 1, unavailable: 1, multipleBatches: true }
      expect(first.metadata.extraction_queue).toEqual(queue)
      expect(parseMemoryStatus(await handlers.status()).extractionQueue).toEqual(queue)

      for (const expected of ["ses_blocked", "ses_second"]) {
        expect(await handlers.retryFailed({ phase: "extraction" })).toEqual({ ok: true })
        await waitForV2BackgroundTasks()
        expect(calls.slice(-2)).toEqual([expected, expected])
      }
      const beforeBulk = calls.length
      if (origin === "panel") {
        expect(await handlers.retryFailed({ phase: "extraction", all: true })).toEqual({ ok: true })
        await waitForV2BackgroundTasks()
      } else {
        const result = await retry.execute({ phase: "extraction", all: true }, ctx)
        expect(result.content).toContain("1 conversation processed. 1 conversation still failed.")
      }
      expect(calls.slice(beforeBulk).sort()).toEqual(["ses_blocked", "ses_blocked", "ses_third", "ses_third"])
      expect(parseMemoryStatus(await handlers.status()).manualRetry).toMatchObject({
        state: "failed",
        conversationsProcessed: 1,
        conversationsFailed: 1,
      })
    } finally {
      await cleanup?.()
    }
  })

  it.each(["update", "bulk"])("pauses a manual %s after the current extraction", async (action) => {
    const f = fakeCtx({ test: true, extract_model: "test/extract", max_rollouts_per_startup: 1 })
    const handlers = f.rpcHandlers as Record<string, (input?: unknown) => Promise<any>>
    const started = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    const idle = Date.now() - 7 * 3600_000
    const sessions = [
      { id: "ses_drain", updated_at: idle },
      { id: "ses_not_started", updated_at: idle - 1000 },
    ]
    f.ctx.session.list = async () => sessions.map(({ id, updated_at }) => ({ id, time: { updated: updated_at } }))
    let calls = 0
    f.ctx.generate.text = async () => {
      calls++
      started.resolve()
      await finish.promise
      return { text: JSON.stringify({ raw_memory: "Note.", rollout_summary: "Recap.", rollout_slug: "recap" }) }
    }
    useFixtureTranscript()
    const cleanup = await setup(f.ctx)
    try {
      const store = new MemoryStore()
      if (action === "bulk") {
        for (const session of sessions) {
          const [claim] = store.claimStage1Jobs([session])
          store.markStage1Failed(session.id, claim!.ownershipToken, "Temporary error")
        }
        expect(await handlers.retryFailed({ phase: "extraction", all: true })).toEqual({ ok: true })
      } else {
        expect(await handlers.consolidateNow()).toEqual({ status: "started" })
      }
      await started.promise
      expect(await handlers.setOption({ key: "generate_memories", value: false })).toEqual({ ok: true })
      const status = parseMemoryStatus(await handlers.status())
      expect(memoryMessages(status, Date.now())[0]?.title).toBe("Pausing learning")
      expect(await handlers.consolidateNow()).toMatchObject({ status: "blocked" })
      finish.resolve()
      await waitForV2BackgroundTasks()
      const after = parseMemoryStatus(await handlers.status())
      expect(store.hasStage1Output("ses_drain")).toBe(true)
      expect(store.hasStage1Output("ses_not_started")).toBe(false)
      expect(calls).toBe(1)
      expect(after.pipelines[0]?.phase2Status).toBe("pending")
      expect(after.manualRetry).toMatchObject({
        state: "blocked",
        message: expect.stringContaining("Stopped because learning was paused."),
      })
      if (action === "bulk") expect(after.manualRetry?.conversationsSkipped).toBe(1)
      expect(memoryMessages(after, Date.now())[0]?.title).toBe("Learning paused")
    } finally {
      finish.resolve()
      await cleanup?.()
    }
  })

  it("reports a scheduled consolidation retry instead of claiming a successful update", async () => {
    const f = fakeCtx()
    const cleanup = await setup(f.ctx)
    try {
      const store = new MemoryStore()
      const claim = store.claimGlobalPhase2Job()
      if (claim.type !== "claimed") throw new Error("expected claim")
      store.markPhase2Failed(claim.ownershipToken, "Transient failure")
      const scheduled = store.phase2JobSnapshot()?.retry_at
      expect(await f.rpcHandlers.consolidateNow()).toEqual({ status: "started" })
      await waitForV2BackgroundTasks()
      const status = parseMemoryStatus(await f.rpcHandlers.status())
      expect(status.manualRetry).toMatchObject({
        action: "update",
        state: "blocked",
        message: expect.stringContaining("An earlier update is waiting to retry until"),
      })
      expect(store.phase2JobSnapshot()?.retry_at).toBe(scheduled)
    } finally {
      await cleanup?.()
    }
  })

  it("resets memory from the panel only with an explicit confirmation", async () => {
    const f = fakeCtx({ generate_memories: false })
    const cleanup = await setup(f.ctx)
    const handlers = f.rpcHandlers as Record<string, (input?: unknown) => Promise<any>>
    const file = path.join(TEST_ROOT, "memories", "MEMORY.md")
    fs.writeFileSync(file, "keep until confirmed\n")
    expect(await handlers.resetMemory({})).toEqual({ ok: false, message: "Reset not confirmed." })
    expect(fs.existsSync(file)).toBe(true)
    expect(await handlers.resetMemory({ confirm: true })).toMatchObject({ ok: true })
    expect(fs.existsSync(file)).toBe(false)
    expect(f.added.some((tool) => tool.name === "memory_reset")).toBe(false)
    await cleanup?.()
  })

  it("provisions V2 agents before enabling generation at runtime", async () => {
    const f = fakeCtx({ generate_memories: false })
    const cleanup = await setup(f.ctx)
    const handlers = f.rpcHandlers as Record<string, (input?: unknown) => Promise<any>>
    expect(f.agentUpdates).toEqual([])
    expect(await handlers.setOption({ key: "generate_memories", value: true })).toEqual({ ok: true })
    expect(f.agentUpdates).toEqual(["memorize", "memorize-extract"])
    expect(parseMemoryStatus(await handlers.status()).generateMemories).toBe(true)
    await cleanup?.()
  })

  it.each([true, false])("refreshes read tools on both toggle directions (dedicated tools: %s)", async (dedicated) => {
    const f = fakeCtx({ generate_memories: false, use_memories: false, dedicated_tools: dedicated })
    const cleanup = await setup(f.ctx)
    const handlers = f.rpcHandlers as Record<string, (input?: unknown) => Promise<any>>
    const names = () => f.added.map((tool) => tool.name)
    expect(names()).toEqual(["memory_inspect", "memory_mode", "memory_retry"])
    expect(await handlers.setOption({ key: "use_memories", value: true })).toEqual({ ok: true })
    expect(names().includes("memory_read")).toBe(dedicated)
    expect(names().includes("memory_add_note")).toBe(dedicated)
    expect(await handlers.setOption({ key: "use_memories", value: false })).toEqual({ ok: true })
    expect(names()).toEqual(["memory_inspect", "memory_mode", "memory_retry"])
    expect(await handlers.setOption({ key: "use_memories", value: false })).toEqual({ ok: true })
    expect(f.toolReloads()).toBe(2)
    await cleanup?.()
  })

  it("rolls back the read toggle if tool reload fails", async () => {
    const f = fakeCtx({ generate_memories: false, use_memories: false })
    const cleanup = await setup(f.ctx)
    f.ctx.tool.reload = async () => {
      throw new Error("reload failed")
    }
    const handlers = f.rpcHandlers as Record<string, (input?: unknown) => Promise<any>>
    expect(await handlers.setOption({ key: "use_memories", value: true })).toEqual({ ok: false })
    expect(parseMemoryStatus(await handlers.status()).useMemories).toBe(false)
    await cleanup?.()
  })

  it("reserves a single home even while the first location is still registering", async () => {
    delete process.env.OPENCODE_CODEX_MEMORY_TEST_ROOT
    const home = path.join(TEST_ROOT, "one")
    const a = fakeCtx({ home })
    const first = setup(a.ctx)
    const store = new MemoryStore()
    await expect(setup(fakeCtx({ home: path.join(TEST_ROOT, "two") }).ctx)).rejects.toThrow("Conflicting memory")
    store.setMemoryMode("ses_original", "disabled")
    expect(store.getMemoryMode("ses_original")).toBe("disabled")
    expect(fs.existsSync(path.join(home, "memory.db"))).toBe(true)
    expect(fs.existsSync(path.join(TEST_ROOT, "two"))).toBe(false)
    await (
      await first
    )?.()
  })

  it("accepts equivalent options from another realm but rejects real differences", () => {
    delete process.env.OPENCODE_CODEX_MEMORY_TEST_ROOT
    const home = path.join(TEST_ROOT, "realm")
    const raw = { home, version: "v2", dual_write: false, nested: { model: "p/m" } }
    const active = reserveMemoryConfig(undefined, raw, TEST_ROOT)
    // OpenCode 2.6 can hand each location the same config JSON from its own
    // module realm, so prototypes differ even though the values do not.
    const foreign = vm.runInNewContext(`(${JSON.stringify(raw)})`)
    expect(() => reserveMemoryConfig(active, foreign, path.join(TEST_ROOT, "two"))).not.toThrow()
    const bare = Object.assign(Object.create(null), foreign)
    expect(() => reserveMemoryConfig(active, bare, path.join(TEST_ROOT, "three"))).not.toThrow()
    expect(() => reserveMemoryConfig(active, { ...raw, version: "v1" }, TEST_ROOT)).toThrow("Conflicting memory")
    expect(() => reserveMemoryConfig(active, { ...raw, home: path.join(TEST_ROOT, "elsewhere") }, TEST_ROOT)).toThrow(
      "Conflicting memory",
    )
  })

  it("keeps other locations alive when one location instance disposes", async () => {
    const { isPluginShuttingDown, pluginShutdownSignal } = require("../src/lifecycle.js")
    fs.writeFileSync(path.join(TEST_ROOT, "memories", "memory_summary.md"), "- shared memory [[ses_x]]\n")
    const a = fakeCtx()
    const cleanupA = await setup(a.ctx)
    const handlersA = a.rpcHandlers as Record<string, (input?: unknown) => Promise<any>>
    expect(await handlersA.setOption({ key: "generate_memories", value: false })).toEqual({ ok: true })

    // A later location boots with its own (default) options: the panel toggle survives.
    const b = fakeCtx()
    b.ctx.location = { directory: path.join(TEST_ROOT, "other") }
    const cleanupB = await setup(b.ctx)
    expect(pluginOptions.generate_memories).toBe(false)
    const signal = pluginShutdownSignal()

    // A toggle from either location reloads tools everywhere.
    expect(await handlersA.setOption({ key: "use_memories", value: false })).toEqual({ ok: true })
    expect(a.toolReloads()).toBe(1)
    expect(b.toolReloads()).toBe(1)
    expect(await handlersA.setOption({ key: "use_memories", value: true })).toEqual({ ok: true })

    await cleanupB?.()
    expect(isPluginShuttingDown()).toBe(false)
    expect(signal.aborted).toBe(false)
    expect(pluginOptions.generate_memories).toBe(false)
    const ev: any = { sessionID: "ses_x", system: [], messages: [] }
    await a.hooks.context[0](ev)
    expect(ev.system[0]?.text).toContain("shared memory")

    await cleanupA?.()
    expect(isPluginShuttingDown()).toBe(true)
    expect(signal.aborted).toBe(true)
  })

  it("closes the last location's DB handle and reopens a distinct handle on the next boot", async () => {
    const first = fakeCtx()
    const cleanup = await setup(first.ctx)
    const db = openDb()
    const statement = db.prepare("SELECT 1")
    statement.get()
    expect(openDb()).toBe(db)
    await cleanup?.()
    expect(statement.isFinalized).toBeTrue()
    expect(() => db.prepare("SELECT 1").get()).toThrow()
    expect(() => openDb()).toThrow(/retired/)

    const next = fakeCtx()
    const cleanupNext = await setup(next.ctx)
    expect(openDb()).not.toBe(db)
    await cleanupNext?.()
  })

  it("attempts every DB close and retains failed handles for retry", () => {
    const first = openDb("v1")
    const second = openDb("v2")
    const firstStatement = first.prepare("SELECT 1")
    const secondStatement = second.prepare("SELECT 1")
    firstStatement.get()
    secondStatement.get()
    const mutable = first as any
    const originalClose = mutable.close
    mutable.close = () => {
      throw new Error("injected close failure")
    }

    try {
      let failure: unknown
      try {
        closeDb()
      } catch (error) {
        failure = error
      }
      expect(isRestartRequired(failure)).toBeTrue()
      expect(failure).toBeInstanceOf(AggregateError)
      expect((failure as AggregateError).errors).toHaveLength(1)
      expect((failure as AggregateError).errors[0].message).toContain("memory.db")
      expect(firstStatement.isFinalized).toBeFalse()
      expect(secondStatement.isFinalized).toBeTrue()
      expect(() => openDb("v1")).toThrow(/retired/)
    } finally {
      mutable.close = originalClose
      closeDb()
      resetDbForBoot()
    }
    expect(firstStatement.isFinalized).toBeTrue()
  })

  it("preserves open and close failures and retains the failed handle", () => {
    const root = path.join(TEST_ROOT, "open-double-fault")
    process.env.OPENCODE_CODEX_MEMORY_TEST_ROOT = root
    const dbPath = path.join(root, "memory.db")
    const prototype = Database.prototype as any
    const originalRun = prototype.run
    const originalClose = prototype.close
    let opened: Database | undefined
    let statement: { isFinalized: boolean } | undefined
    prototype.run = function (this: Database, ...args: any[]) {
      if (this.filename === dbPath && String(args[0]).startsWith("PRAGMA journal_mode")) {
        opened = this
        throw new Error("injected open failure")
      }
      return originalRun.apply(this, args)
    }
    prototype.close = function (this: Database, ...args: any[]) {
      if (this.filename === dbPath) throw new Error("injected close failure")
      return originalClose.apply(this, args)
    }

    let failure: unknown
    try {
      try {
        openDb("v1")
      } catch (error) {
        failure = error
      }
      expect(isRestartRequired(failure)).toBeTrue()
      expect(failure).toBeInstanceOf(AggregateError)
      expect((failure as AggregateError).errors).toHaveLength(2)
      expect(errorTree(failure)).toContain("injected open failure")
      expect(errorTree(failure)).toContain("injected close failure")
      expect(opened).toBeDefined()
      statement = opened!.prepare("SELECT 1")
      expect(() => openDb("v1")).toThrow(/retired/)
    } finally {
      prototype.run = originalRun
      prototype.close = originalClose
      closeDb()
      resetDbForBoot()
    }
    expect(statement?.isFinalized).toBeTrue()
    const replacement = openDb("v1")
    expect(replacement).not.toBe(opened)
    closeDb()
  })

  it("latches setup drain failures across fresh runtime generations", async () => {
    const ownerAPath = "../src/v2/runtime-owner.js?setup-drain-a"
    const ownerBPath = "../src/v2/runtime-owner.js?setup-drain-b"
    const ownerA = (await import(ownerAPath)) as typeof import("../src/v2/runtime-owner.js")
    const ownerB = (await import(ownerBPath)) as typeof import("../src/v2/runtime-owner.js")
    ownerA.resetV2RuntimeOwnerForTest()
    const first = fakeCtx()
    const db = openDb()
    const statement = db.prepare("SELECT 1")
    statement.get()
    const mutable = db as any
    const originalClose = mutable.close
    mutable.close = () => {
      throw new Error("injected close failure")
    }
    first.ctx.rpc.register = async () => {
      throw new Error("injected attach failure")
    }
    let fresh: typeof import("../src/v2/plugin.js") | undefined
    let successorCleanup: (() => void | Promise<void>) | void = undefined

    try {
      let failure: unknown
      try {
        await ownerA.setupRuntimeOwner(first.ctx, setup)
      } catch (error) {
        failure = error
      }
      expect(isRestartRequired(failure)).toBeTrue()
      expect(errorTree(failure)).toContain("injected attach failure")
      expect(errorTree(failure)).toContain("injected close failure")
      expect(errorTree(failure)).toContain("fully restart OpenCode")
      const status = ownerA.runtimeOwnerStatusForTest()
      expect(status.generation).not.toBeNull()
      expect(status.active).toBe(0)
      expect(status.retiring).toBeTrue()

      const freshPath = "../src/v2/plugin.js?setup-drain-successor"
      const freshPlugin = (await import(freshPath)) as typeof import("../src/v2/plugin.js")
      fresh = freshPlugin
      const next = fakeCtx()
      let successorError: unknown
      try {
        successorCleanup = await ownerB.setupRuntimeOwner(next.ctx, freshPlugin.setup)
      } catch (error) {
        successorError = error
      }
      expect(isRestartRequired(successorError)).toBeTrue()
      expect(errorTree(successorError)).toContain("fully restart OpenCode")
      expect(Object.keys(next.rpcHandlers)).toHaveLength(0)
      expect(statement.isFinalized).toBeFalse()
      expect(() => openDb()).toThrow(/retired/)
    } finally {
      mutable.close = originalClose
      try {
        await successorCleanup?.()
      } catch {}
      closeDb()
      fresh?.resetV2ModuleStateForTest()
      resetV2ModuleStateForTest()
      resetDbForBoot()
      ownerA.resetV2RuntimeOwnerForTest()
      ownerB.resetV2RuntimeOwnerForTest()
    }
    expect(statement.isFinalized).toBeTrue()
  })

  it("reports extraction claims and distinguishes disabled memory from read-only", async () => {
    const f = fakeCtx({ generate_memories: false, use_memories: false })
    const cleanup = await setup(f.ctx)
    expect(parseMemoryStatus(await f.rpcHandlers.status()).activity).toBe("disabled")
    // A job already claimed by another worker remains visible even if this
    // location disables future generation.
    const store = new MemoryStore()
    store.claimStage1Jobs([{ id: "ses_extracting", updated_at: Date.now() }])
    expect(parseMemoryStatus(await f.rpcHandlers.status()).activity).toBe("extracting")
    await cleanup?.()
  })

  it("registers tools, hooks and the memorize agent; applies options", async () => {
    const f = fakeCtx({ generate_memories: false })
    const cleanup = await setup(f.ctx)
    expect(f.added.map((t) => t.name).sort()).toEqual([
      "memory_add_note",
      "memory_inspect",
      "memory_list",
      "memory_mode",
      "memory_read",
      "memory_retry",
      "memory_search",
    ])
    expect(f.added.every((t) => t.options?.codemode === false)).toBe(true)
    expect(Object.keys(f.hooks).sort()).toEqual([
      "compaction",
      "context",
      "execute.before",
      "fork",
      "generate",
      "prompt",
      "title",
    ])
    expect(f.agentUpdates).toEqual([])
    await (cleanup as () => unknown)?.()
    await waitForV2BackgroundTasks()
  })

  it("prompt hook stamps the session mode without running the pipeline when generation is off", async () => {
    const f = fakeCtx({ generate_memories: false })
    await setup(f.ctx)
    await f.hooks.prompt[0]({ sessionID: "ses_new1", prompt: { text: "hi" } })
    await waitForV2BackgroundTasks()
    expect(new MemoryStore().getMemoryMode("ses_new1")).toBe("disabled")
  })

  it("hydrates V2 routing state from host session metadata", async () => {
    const f = fakeCtx({ generate_memories: false })
    f.sessionMetadata.set("ses_meta", {
      [SESSION_METADATA_KEY]: { version: "v2", mode: "disabled", polluted: false },
    })
    const cleanup = await setup(f.ctx)
    try {
      await f.hooks.prompt[0]({ sessionID: "ses_meta", prompt: { text: "hi" } })
      await hydrateSessionState("ses_meta")
      await waitForV2BackgroundTasks()
      expect(sessionMemoryVersion("ses_meta")).toBe("v2")
      expect(new MemoryStore().getMemoryMode("ses_meta")).toBe("disabled")
      expect(f.sessionUpdates.some((input) => input.sessionID === "ses_meta")).toBe(false)
    } finally {
      await cleanup?.()
    }
  })

  it("uses routing metadata from the global list without reading or updating each session", async () => {
    const f = fakeCtx({ generate_memories: false })
    let reads = 0
    const now = Date.now()
    Object.assign(f.ctx.session, {
      list: async () => ({
        data: [
          { id: "ses_clean", time: { updated: now } },
          {
            id: "ses_inherited",
            time: { updated: now },
            metadata: { [SESSION_METADATA_KEY]: { mode: "polluted", polluted: true } },
          },
        ],
      }),
      get: async () => {
        reads++
        throw new Error("Per-session request was unnecessary")
      },
    })
    const cleanup = await setup(f.ctx)
    try {
      const { selectEligibleSessions } = await import("../src/capture.js")
      const store = new MemoryStore()
      const eligible = await selectEligibleSessions(store, { maxAgeDays: 1, minIdleHours: 0 }, true)
      expect(eligible.map(({ id }) => id)).toEqual(["ses_clean"])
      expect(store.isPolluted("ses_inherited")).toBe(true)
      expect(reads).toBe(0)
      expect(f.sessionUpdates).toEqual([])
    } finally {
      await cleanup?.()
    }
  })

  it.each([
    ["enabled", {}],
    ["reads disabled", { use_memories: false }],
    ["dedicated tools disabled", { dedicated_tools: false }],
  ])("context hook preserves unsettled tool calls with memory %s", async (_label, options) => {
    fs.writeFileSync(path.join(TEST_ROOT, "memories", "MEMORY.md"), "Cachy paste clipboard\n")
    const f = fakeCtx(options)
    await setup(f.ctx)
    const ev: any = {
      sessionID: "ses_x",
      system: [],
      messages: [
        {
          role: "assistant",
          content: [
            {
              type: "tool-call",
              id: "call_missing",
              name: "memory_search",
              input: { queries: ["Cachy"], path: "MEMORY.md" },
            },
            { type: "tool-call", id: "call_read", name: "memory_read", input: { path: "MEMORY.md" } },
            { type: "tool-call", id: "call_list", name: "memory_list", input: {} },
            { type: "tool-call", id: "call_inspect", name: "memory_inspect", input: {} },
            { type: "tool-call", id: "call_note", name: "memory_add_note", input: { note: "remember me" } },
            { type: "tool-call", id: "call_mode", name: "memory_mode", input: { mode: "disabled" } },
          ],
        },
      ],
    }
    const original = structuredClone(ev.messages)
    await f.hooks.context[0](ev)
    expect(ev.messages).toEqual(original)
    // A later request must not replace historical results with fresh file
    // contents or manufacture retry advice for a possibly committed mutation.
    fs.writeFileSync(path.join(TEST_ROOT, "memories", "MEMORY.md"), "changed after the tool call\n")
    await f.hooks.context[0](ev)
    expect(ev.messages).toEqual(original)
  })

  it("context hook leaves a memory tool call alone when its result is already present", async () => {
    const f = fakeCtx()
    await setup(f.ctx)
    const ev: any = {
      sessionID: "ses_x",
      system: [],
      messages: [
        {
          role: "assistant",
          content: [{ type: "tool-call", id: "call_done", name: "memory_search", input: { queries: ["x"] } }],
        },
        {
          role: "tool",
          content: [
            { type: "tool-result", id: "call_done", name: "memory_search", result: { type: "text", value: "kept" } },
          ],
        },
      ],
    }
    await f.hooks.context[0](ev)
    expect(ev.messages).toHaveLength(2)
    expect(ev.messages[1].content[0].result.value).toBe("kept")
  })

  it("context hook injects the summary as a text system part", async () => {
    fs.writeFileSync(path.join(TEST_ROOT, "memories", "memory_summary.md"), "- v2 memory [[ses_x]]\n")
    const f = fakeCtx()
    await setup(f.ctx)
    const ev: any = { sessionID: "ses_x", system: [], messages: [] }
    await f.hooks.context[0](ev)
    expect(ev.system).toHaveLength(1)
    expect(ev.system[0].type).toBe("text")
    expect(ev.system[0].text).toContain("v2 memory")
    expect(ev.system[0].text).toContain("```memory-citation")
    expect(ev.system[0].text).not.toContain("<citation_entries>")
  })

  it("context hook strips citations from assistant parts", async () => {
    const f = fakeCtx()
    await setup(f.ctx)
    const ev: any = {
      sessionID: "ses_x",
      system: [],
      messages: [
        {
          id: "m1",
          role: "assistant",
          content: [
            { type: "text", text: "x <memory-citation><session_ids><id>ses_q</id></session_ids></memory-citation>" },
          ],
        },
      ],
    }
    await f.hooks.context[0](ev)
    expect(ev.messages[0].content[0].text).toBe("x")
    expect(ev.messages[0].content[0].text).not.toContain("memory-citation")
  })

  it("drops text parts that were only a citation block", async () => {
    const f = fakeCtx()
    await setup(f.ctx)
    const ev: any = {
      sessionID: "ses_x",
      system: [],
      messages: [
        {
          role: "assistant",
          content: [
            { type: "text", text: "answer" },
            { type: "text", text: "```memory-citation\nsessions: ses_q\n```" },
          ],
        },
      ],
    }
    await f.hooks.context[0](ev)
    expect(ev.messages[0].content).toEqual([{ type: "text", text: "answer" }])
  })

  it("compaction hook strips citations without injecting memory", async () => {
    fs.writeFileSync(path.join(TEST_ROOT, "memories", "memory_summary.md"), "- v2 memory [[ses_x]]\n")
    const f = fakeCtx()
    await setup(f.ctx)
    const ev: any = {
      sessionID: "ses_x",
      system: [],
      messages: [
        {
          id: "m1",
          role: "assistant",
          content: [
            { type: "text", text: "x <memory-citation><session_ids><id>ses_q</id></session_ids></memory-citation>" },
          ],
        },
      ],
    }
    await f.hooks.compaction[0](ev)
    expect(ev.messages[0].content[0].text).toBe("x")
    expect(ev.system).toEqual([])
  })

  it("session.deleted drops extracted memory like V1", async () => {
    const store = new MemoryStore()
    store.upsertStage1Output({
      session_id: "ses_gone_user",
      source_updated_at: 1,
      raw_memory: "m",
      rollout_summary: "s",
      rollout_slug: null,
      generated_at: 1,
    })
    const f = fakeCtx({}, [{ type: "session.deleted", data: { info: { id: "ses_gone_user" } } }])
    await setup(f.ctx)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(new MemoryStore().stage1Outputs().some((row) => row.session_id === "ses_gone_user")).toBe(false)
  })

  it("accounts citations from durable text.ended events and reconciles later context", async () => {
    const store = new MemoryStore()
    store.upsertStage1Output({
      session_id: "ses_cited",
      source_updated_at: 1,
      raw_memory: "m",
      rollout_summary: "s",
      rollout_slug: null,
      generated_at: 1,
    })
    const f = fakeCtx({}, [
      {
        type: "session.text.ended",
        data: {
          sessionID: "ses_main",
          assistantMessageID: "msg_durable",
          text: "answer\n```memory-citation\nsessions: ses_cited\n```",
        },
      },
    ])
    await setup(f.ctx)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(new MemoryStore().stage1Outputs().find((row) => row.session_id === "ses_cited")?.usage_count).toBe(1)

    const ev: any = {
      sessionID: "ses_main",
      system: [],
      messages: [
        {
          id: "msg_durable",
          role: "assistant",
          content: [{ type: "text", text: "answer\n```memory-citation\nsessions: ses_cited\n```" }],
        },
      ],
    }
    await f.hooks.context[0](ev)
    expect(new MemoryStore().stage1Outputs().find((row) => row.session_id === "ses_cited")?.usage_count).toBe(1)
  })

  it.each(["context", "compaction", "generate", "title"])(
    "strips id-less %s context without double-counting durable citations",
    async (hook) => {
      const text = "answer\n```memory-citation\nsessions: ses_cited\n```"
      const store = new MemoryStore()
      store.upsertStage1Output({
        session_id: "ses_cited",
        source_updated_at: 1,
        raw_memory: "m",
        rollout_summary: "s",
        rollout_slug: null,
        generated_at: 1,
      })
      const f = fakeCtx({}, [
        { type: "session.text.ended", data: { sessionID: "ses_main", assistantMessageID: "msg_reply", text } },
      ])
      const cleanup = await setup(f.ctx)
      await new Promise((resolve) => setTimeout(resolve, 0))
      for (let i = 0; i < 2; i++) {
        const ev: any = {
          sessionID: "ses_main",
          system: [],
          messages: [
            { role: "user", content: [{ type: "text", text }] },
            { role: "tool", content: [{ type: "text", text }] },
            { role: "assistant", content: [{ type: "text", text }] },
          ],
        }
        await f.hooks[hook][0](ev)
        expect(ev.messages.map((m: any) => m.content[0].text)).toEqual([text, text, "answer"])
      }
      expect(store.stage1Outputs()[0].usage_count).toBe(1)
      await cleanup?.()
    },
  )

  it("tool hook marks websearch sessions polluted when the guard is on", async () => {
    const f = fakeCtx()
    await setup(f.ctx)
    const { applyPluginOptions } = require("../src/options-runtime.js")
    applyPluginOptions({ disable_on_external_context: true })
    await f.hooks["execute.before"][0]({ tool: "websearch", sessionID: "ses_pol" })
    expect(new MemoryStore().isPolluted("ses_pol")).toBe(true)
  })
  it("classifies MCP calls using the originating location's catalog", async () => {
    const a = fakeCtx({ disable_on_external_context: true })
    const b = fakeCtx({ disable_on_external_context: true })
    b.ctx.mcp.list = async () => ({ data: [{ name: "only.here", status: "connected" }] })
    const closeA = await setup(a.ctx)
    const closeB = await setup(b.ctx)
    await Promise.all([
      a.hooks["execute.before"][0]({ sessionID: "ses_a", tool: "only_here_lookup" }),
      b.hooks["execute.before"][0]({ sessionID: "ses_b", tool: "only_here_lookup" }),
    ])
    const store = new MemoryStore()
    expect(store.isPolluted("ses_a")).toBe(false)
    expect(store.isPolluted("ses_b")).toBe(true)
    await closeA?.()
    await closeB?.()
  })
})
