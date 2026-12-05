import { describe, it, expect, afterEach } from "bun:test"
import path from "path"
import {
  buildMemorizeAgent,
  buildMemorizeExtractAgent,
  consolidationPermissions,
  ensureV2Agents,
  toHealthAgentDefinition,
  MEMORIZE_SYSTEM,
  MEMORIZE_EXTRACT_SYSTEM,
} from "../src/v2/agents.js"
import { memoryRoot } from "../src/paths.js"
import { getAgentHealth, resetAgentHealth } from "../src/agent-health.js"
import { resetPluginOptions } from "../src/options.js"
import { applyPluginOptions } from "../src/index.js"

const SHIPPED_V2 = {
  memorize: buildMemorizeAgent(),
  "memorize-extract": buildMemorizeExtractAgent(),
}
const ALLOWED_V2_ACTIONS = new Set(["read", "edit", "glob", "grep", "external_directory"])

function fakeAgentCtx(existing: Record<string, any> = {}) {
  const updates: { id: string; applied: Record<string, unknown> }[] = []
  const removed: string[] = []
  return {
    updates,
    removed,
    ctx: {
      agent: {
        get: async (input: { agentID: string }) => {
          if (existing[input.agentID]) return { data: existing[input.agentID] }
          throw new Error("Agent not found: " + input.agentID)
        },
        transform: async (cb: (editor: any) => void) => {
          const editor = {
            get: (id: string) => existing[id],
            update: (id: string, fn: (a: Record<string, unknown>) => void) => {
              const cur: Record<string, unknown> = { ...(existing[id] ?? { id, name: id }) }
              fn(cur)
              updates.push({ id, applied: cur })
            },
            remove: (id: string) => {
              removed.push(id)
            },
          }
          cb(editor)
        },
      },
    },
  }
}

afterEach(() => {
  resetAgentHealth()
  resetPluginOptions()
})

describe("v2 agent definitions", () => {
  it("ships both agents in V2 form (extract is hidden: extraction uses generate.text)", () => {
    expect(Object.keys(SHIPPED_V2).sort()).toEqual(["memorize", "memorize-extract"])
    expect(SHIPPED_V2["memorize-extract"].hidden).toBe(true)
    expect(SHIPPED_V2["memorize-extract"].system).toBe(MEMORIZE_EXTRACT_SYSTEM)
  })

  it("memorize uses a deny-first allowlist with V2 action names", () => {
    const def = SHIPPED_V2.memorize
    expect(def.mode).toBe("subagent")
    expect(typeof def.system).toBe("string")
    expect(def.system).toBe(MEMORIZE_SYSTEM)
    const rules = def.permissions as { action: string; resource: string; effect: string }[]
    expect(rules[0]).toEqual({ action: "*", resource: "*", effect: "deny" })
    for (const rule of rules) {
      if (rule.effect === "allow") {
        expect(ALLOWED_V2_ACTIONS.has(rule.action), `unexpected allowed action ${rule.action}`).toBe(true)
        if (rule.action === "glob" || rule.action === "grep") expect(rule.resource).toBe("*")
        else expect([memoryRoot(), path.join(memoryRoot(), "*")]).toContain(rule.resource)
      }
    }
    const allows = new Set(rules.filter((r) => r.effect === "allow").map((r) => r.action))
    for (const tool of ["read", "edit", "glob", "grep"]) {
      expect(allows.has(tool), `missing allow for ${tool}`).toBe(true)
    }
    // V2 folds write/patch into edit; shell/subagent/network tools stay denied.
    expect(allows.has("write")).toBe(false)
    expect(allows.has("shell")).toBe(false)
    expect(allows.has("subagent")).toBe(false)
  })

  it("grants the session-relative memory root without opening the project", () => {
    const root = path.join("/home/user", ".local", "share", "opencode", "memories")
    const rules = consolidationPermissions(root, "/home/user")
    const edit = rules.filter((r) => r.action === "edit").map((r) => r.resource)
    expect(edit).toEqual([
      ".local/share/opencode/memories",
      ".local/share/opencode/memories/*",
      root,
      path.join(root, "*"),
    ])
    expect(edit).not.toContain("*")
    expect(edit).not.toContain("README.md")
    expect(rules.filter((r) => r.action === "read").map((r) => r.resource)).toEqual(edit)
    expect(rules.filter((r) => r.action === "external_directory").map((r) => r.resource)).toEqual([
      root,
      path.join(root, "*"),
    ])
  })

  it("grants a specific ../ prefix when the session does not contain the root", () => {
    const root = "/data/opencode/memories"
    const sessionDir = "/home/user/project"
    const posix = path.relative(sessionDir, root).split(path.sep).join("/")
    const edit = consolidationPermissions(root, sessionDir)
      .filter((r) => r.action === "edit")
      .map((r) => r.resource)
    expect(posix.startsWith("../")).toBe(true)
    expect(edit).toContain(posix)
    expect(edit).toContain(`${posix}/*`)
    expect(edit).not.toContain("../*")
    expect(edit).not.toContain("*")
  })

  it.each(["", "rollout_summaries", "skills/nested"])(
    "bounds relative access from a helper inside memory: %s",
    (suffix) => {
      const root = path.resolve("/home/user/.local/share/opencode/memories")
      const directory = path.join(root, suffix)
      const rules = consolidationPermissions(root, directory)
      // Host-style anchored wildcard matching; resources have already been normalized.
      const matches = (pattern: string, value: string) =>
        new RegExp(
          "^" +
            pattern
              .replace(/[.+^${}()|[\]\\]/g, "\\$&")
              .replaceAll("*", ".*")
              .replaceAll("?", ".") +
            "$",
          "s",
        ).test(value)
      const effect = (action: string, resource: string) =>
        rules
          .filter(
            (r) =>
              matches(r.action, action) && matches(r.resource.replaceAll("\\", "/"), resource.replaceAll("\\", "/")),
          )
          .at(-1)?.effect
      for (const action of ["read", "edit"]) {
        expect(effect(action, "local.md")).toBe("allow")
        expect(effect(action, path.relative(directory, path.join(root, "memory_summary.md")))).toBe("allow")
        expect(effect(action, path.relative(directory, path.dirname(root)))).toBe("deny")
        expect(effect(action, path.relative(directory, path.join(path.dirname(root), "memories_v2/file.md")))).toBe(
          "deny",
        )
        expect(effect(action, "/outside/file.md")).toBe("deny")
        expect(effect(action, "C:/outside/file.md")).toBe("deny")
        expect(effect(action, path.join(root, "file.md"))).toBe("allow")
      }
      expect(effect("external_directory", "*")).toBe("deny")
    },
  )

  it("built memorize agent adds the memory-root external_directory grant", () => {
    const def = buildMemorizeAgent()
    expect(def.system).toBe(SHIPPED_V2.memorize.system)
    const grant = def.permissions.find((r) => r.action === "external_directory" && r.resource.endsWith("*"))
    expect(grant).toEqual({ action: "external_directory", resource: path.join(memoryRoot(), "*"), effect: "allow" })
  })

  it("built extract agent is hidden and deny-all", () => {
    const def = buildMemorizeExtractAgent()
    expect(def.hidden).toBe(true)
    expect(def.mode).toBe("subagent")
    expect(def.system).toBe(SHIPPED_V2["memorize-extract"].system)
    expect(def.permissions).toEqual([{ action: "*", resource: "*", effect: "deny" }])
  })
})

describe("ensureV2Agents", () => {
  it.each([
    ["v1", false],
    ["v1", true],
    ["v2", false],
    ["v2", true],
  ] as const)("records healthy shipped agents with version=%s dual_write=%j", async (version, dual_write) => {
    applyPluginOptions({ version, dual_write })
    const f = fakeAgentCtx()
    await ensureV2Agents(f.ctx as any)
    const grants = f.updates[0].applied.permissions as { action: string; resource: string; effect: string }[]
    expect(grants.filter((rule) => rule.action === "external_directory" && rule.resource.endsWith("*"))).toEqual(
      (dual_write ? (["v1", "v2"] as const) : [version]).map((writer) => ({
        action: "external_directory",
        resource: path.join(memoryRoot(writer), "*"),
        effect: "allow",
      })),
    )
    expect(getAgentHealth().agents.memorize).toMatchObject({ source: "shipped", healthy: true, issues: [] })
    expect(getAgentHealth().agents["memorize-extract"]).toMatchObject({ source: "shipped", healthy: true, issues: [] })
  })

  it("creates both agents when absent and records shipped health", async () => {
    const f = fakeAgentCtx()
    await ensureV2Agents(f.ctx as any)
    expect(f.updates.map((u) => u.id)).toEqual(["memorize", "memorize-extract"])
    const applied = f.updates[0].applied as any
    expect(applied.mode).toBe("subagent")
    expect(applied.system).toBe(MEMORIZE_SYSTEM)
    expect(f.updates[1].applied).toMatchObject({ mode: "subagent", hidden: true })
    expect(getAgentHealth().agents.memorize).toMatchObject({ source: "shipped", healthy: true, issues: [] })
    expect(getAgentHealth().agents["memorize-extract"]).toMatchObject({ source: "shipped", healthy: true, issues: [] })
  })

  it("patches a shipped memorize that is missing the memory-root grant", async () => {
    const incomplete = {
      id: "memorize",
      mode: "subagent",
      description: "Memory consolidation agent (opencode-codex-memory)",
      system: MEMORIZE_SYSTEM,
      permissions: [{ action: "*", resource: "*", effect: "deny" }],
    }
    const f = fakeAgentCtx({ memorize: incomplete })
    await ensureV2Agents(f.ctx as any)
    expect(f.updates.map((u) => u.id)).toContain("memorize")
    const applied = f.updates.find((u) => u.id === "memorize")!.applied as { permissions?: { action?: string }[] }
    expect(applied.permissions?.some((r) => r.action === "external_directory")).toBe(true)
  })

  it("leaves a user-defined memorize untouched and records override health", async () => {
    const userDef = {
      id: "memorize",
      mode: "subagent",
      system: "custom",
      permissions: [{ action: "*", resource: "*", effect: "allow" }],
    }
    const f = fakeAgentCtx({ memorize: userDef })
    await ensureV2Agents(f.ctx as any)
    // Only the absent extract agent is created; the override is preserved.
    expect(f.updates.map((u) => u.id)).toEqual(["memorize-extract"])
    const health = getAgentHealth()
    expect(health.agents.memorize.source).toBe("user_override")
    expect(health.agents.memorize.healthy).toBe(false)
  })

  it("skips provisioning when generation is off", async () => {
    applyPluginOptions({ generate_memories: false })
    const f = fakeAgentCtx()
    await ensureV2Agents(f.ctx as any)
    expect(f.updates).toEqual([])
    expect(getAgentHealth().generationEnabled).toBe(false)
  })

  it("health conversion maps edit to edit+write", () => {
    const v1 = toHealthAgentDefinition(buildMemorizeAgent()) as any
    expect(v1.mode).toBe("subagent")
    expect(v1.permission["*"]).toBe("deny")
    expect(v1.permission.edit).toBe("allow")
    expect(v1.permission.write).toBe("allow")
    expect(v1.permission.read).toBe("allow")
    expect(v1.permission.glob).toBe("allow")
    expect(v1.permission.grep).toBe("allow")
  })
})
