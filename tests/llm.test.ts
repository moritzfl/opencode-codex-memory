import { afterEach, beforeEach, describe, it, expect } from "bun:test"
import { beginPluginShutdown, resetPluginLifecycle } from "../src/lifecycle.js"
import {
  parseExtraction,
  validateExtraction,
  extractViaSubagent,
  consolidateViaSubagent,
  setPluginInput,
  fillTemplate,
  cleanupOldSubSessions,
  isMemorySubSession,
  resolveExtractionModel,
  setConfigGetTimeoutForTest,
  setProviderListTimeoutForTest,
  setStaleDeleteBatchTimeoutForTest,
  setSubSessionCreateTimeoutForTest,
  SubagentTimeoutError,
  SubagentCancelledError,
  SubagentShutdownError,
} from "../src/llm.js"
import { SCAN_LIMIT } from "../src/store.js"
import { isProviderCapacityBlocked, ProviderCapacityError, resetRateLimitForTest } from "../src/ratelimit.js"
import { getRecentDiagnostics, resetDiagnosticsForTest } from "../src/diagnostics.js"

describe("fillTemplate", () => {
  it("substitutes placeholders", () => {
    expect(fillTemplate("id: {{ session_id }}", { session_id: "s1" })).toBe("id: s1")
  })

  it("does not expand $-patterns in the value", () => {
    const out = fillTemplate("body: {{ transcript }}", { transcript: "price is $& and $' and $1" })
    expect(out).toBe("body: price is $& and $' and $1")
  })
})

describe("parseExtraction", () => {
  it("parses a clean JSON object", () => {
    const raw = JSON.stringify({ raw_memory: "rm", rollout_summary: "rs", rollout_slug: "slug-1" })
    const r = parseExtraction(raw)!
    expect(r.raw_memory).toBe("rm")
    expect(r.rollout_summary).toBe("rs")
    expect(r.rollout_slug).toBe("slug-1")
  })

  it("parses JSON wrapped in code fences", () => {
    const raw = "```json\n" + JSON.stringify({ raw_memory: "rm", rollout_summary: "rs", rollout_slug: "x" }) + "\n```"
    expect(parseExtraction(raw)!.raw_memory).toBe("rm")
  })

  it("parses JSON embedded in prose", () => {
    const raw = "Here is the result:\n" + JSON.stringify({ raw_memory: "rm", rollout_summary: "rs" }) + "\nDone."
    const r = parseExtraction(raw)!
    expect(r.raw_memory).toBe("rm")
    expect(r.rollout_slug).toBeNull()
  })

  it("preserves braces and escaped quotes in a recap surrounded by examples", () => {
    const recap = {
      raw_memory: 'Example: { "quoted": "\\\\value}" }\n```json\n{}\n```',
      rollout_summary: "Use the structured recap.",
      rollout_slug: "example",
    }
    const raw = `Use {this format}:\n\`\`\`json\n${JSON.stringify(recap)}\n\`\`\`\nDiagnostics: {"status":200}`
    expect(parseExtraction(raw)).toEqual(recap)
  })

  it("rejects a cut-off recap even when its string values contain closing braces", () => {
    const raw = '{"raw_memory":"Keep the literal } here","rollout_summary":"This was cut off'
    expect(() => parseExtraction(raw)).toThrow("extraction response contained incomplete JSON")
  })

  it.each(["v1", "v2"] as const)("repairs a missing final brace after all %s fields", (version) => {
    const recap = {
      raw_memory: 'Keep the literal "}" and backslash \\.',
      rollout_summary: "A recap.",
      rollout_slug: "recap",
    }
    const unclosed = JSON.stringify(recap).slice(0, -1)
    expect(parseExtraction(`\`\`\`json\n${unclosed}\n\`\`\``, version)).toEqual(
      version === "v1" ? recap : { ...recap, raw_memory: "" },
    )
  })

  it("does not repair a cut-off object before its last required field", () => {
    expect(() => parseExtraction('{"raw_memory":"note","rollout_summary":"recap"')).toThrow("incomplete JSON")
  })

  it("rejects malformed JSON without including the response in the error", () => {
    const raw = '{"raw_memory":"private output" "rollout_summary":"summary","rollout_slug":"recap"}'
    expect(() => parseExtraction(raw)).toThrow(/^extraction response contained malformed JSON$/)
  })

  it("rejects competing recap objects instead of choosing one", () => {
    const raw = '{"rollout_summary":"first"}\n{"rollout_summary":"second"}'
    expect(() => parseExtraction(raw, "v2")).toThrow("extraction response contained multiple recap objects")
  })

  it("returns null for the all-empty no-op response", () => {
    const raw = JSON.stringify({ raw_memory: "", rollout_summary: "", rollout_slug: "" })
    expect(parseExtraction(raw)).toBeNull()
  })

  it("treats a whitespace-only response as a no-op", () => {
    const raw = JSON.stringify({ raw_memory: "  \n", rollout_summary: " ", rollout_slug: "" })
    expect(parseExtraction(raw)).toBeNull()
  })

  // codex phase1: empty raw_memory OR empty rollout_summary → SucceededNoOutput
  it("returns null when only raw_memory is empty", () => {
    const raw = JSON.stringify({ raw_memory: "", rollout_summary: "rs", rollout_slug: "x" })
    expect(parseExtraction(raw)).toBeNull()
  })

  it("returns null when only rollout_summary is empty", () => {
    const raw = JSON.stringify({ raw_memory: "rm", rollout_summary: "  ", rollout_slug: "x" })
    expect(parseExtraction(raw)).toBeNull()
  })

  it("normalizes an empty slug to null", () => {
    const raw = JSON.stringify({ raw_memory: "rm", rollout_summary: "rs", rollout_slug: "" })
    expect(parseExtraction(raw)!.rollout_slug).toBeNull()
  })

  it("throws when no JSON object is present", () => {
    expect(() => parseExtraction("no json here")).toThrow()
  })

  it("throws when required fields are missing", () => {
    expect(() => parseExtraction(JSON.stringify({ rollout_summary: "rs" }))).toThrow()
  })

  it("throws when raw_memory echoes the template skeleton", () => {
    const raw = JSON.stringify({
      raw_memory: "task_outcome: <success|partial|fail|uncertain>",
      rollout_summary: "rs",
      rollout_slug: "slug",
    })
    expect(() => parseExtraction(raw)).toThrow()
  })
})

describe("sub-agent model resolution", () => {
  afterEach(() => {
    setConfigGetTimeoutForTest()
    setPluginInput({ client: undefined } as any)
  })

  it("does not cache a transient config error", async () => {
    let calls = 0
    setPluginInput({
      client: {
        config: {
          get: async () =>
            ++calls === 1 ? { error: { message: "temporary" } } : { data: { small_model: "healthy/model" } },
        },
      },
    } as any)
    expect(await resolveExtractionModel()).toBeUndefined()
    expect(await resolveExtractionModel()).toBe("healthy/model")
    expect(calls).toBe(2)
  })

  it("bounds and aborts a stalled config lookup", async () => {
    let signal: AbortSignal | undefined
    setPluginInput({
      client: {
        config: {
          get: async (opts: { signal?: AbortSignal }) => {
            signal = opts.signal
            return new Promise(() => {})
          },
        },
      },
    } as any)
    setConfigGetTimeoutForTest(20)
    expect(await resolveExtractionModel()).toBeUndefined()
    expect(signal?.aborted).toBe(true)
  })

  it("coalesces lookups and ignores a stale client response", async () => {
    let resolveOld!: (value: unknown) => void
    let oldCalls = 0
    setPluginInput({
      client: {
        config: {
          get: async () => {
            oldCalls++
            return new Promise((resolve) => {
              resolveOld = resolve
            })
          },
        },
      },
    } as any)
    const oldA = resolveExtractionModel()
    const oldB = resolveExtractionModel()
    await Promise.resolve()
    expect(oldCalls).toBe(1)

    setPluginInput({
      client: { config: { get: async () => ({ data: { small_model: "new/model" } }) } },
    } as any)
    expect(await resolveExtractionModel()).toBe("new/model")
    resolveOld({ data: { small_model: "old/model" } })
    expect(await oldA).toBeUndefined()
    expect(await oldB).toBeUndefined()
    expect(await resolveExtractionModel()).toBe("new/model")
  })
})

// validateExtraction guards the parsed object before it reaches the store.
describe("validateExtraction", () => {
  it("accepts a well-formed structured object", () => {
    const r = validateExtraction({ raw_memory: "rm", rollout_summary: "rs", rollout_slug: "slug-1" })!
    expect(r.raw_memory).toBe("rm")
    expect(r.rollout_summary).toBe("rs")
    expect(r.rollout_slug).toBe("slug-1")
  })

  it("returns null for the all-empty no-op object", () => {
    expect(validateExtraction({ raw_memory: "", rollout_summary: "", rollout_slug: "" })).toBeNull()
  })

  it("returns null when either required field is blank", () => {
    expect(validateExtraction({ raw_memory: "rm", rollout_summary: "  ", rollout_slug: "x" })).toBeNull()
    expect(validateExtraction({ raw_memory: " ", rollout_summary: "rs", rollout_slug: "x" })).toBeNull()
  })

  it("normalizes a blank slug to null", () => {
    expect(validateExtraction({ raw_memory: "rm", rollout_summary: "rs", rollout_slug: "" })!.rollout_slug).toBeNull()
  })

  it("throws when required fields are missing or mistyped", () => {
    expect(() => validateExtraction({ rollout_summary: "rs" })).toThrow()
    expect(() => validateExtraction({ raw_memory: 5 as unknown as string, rollout_summary: "rs" })).toThrow()
  })

  it("throws when raw_memory echoes the template skeleton", () => {
    expect(() =>
      validateExtraction({ raw_memory: "task: <primary task signature>", rollout_summary: "rs", rollout_slug: "s" }),
    ).toThrow()
  })

  it("v2 accepts summary-only output and treats empty summary as no-op", () => {
    const r = validateExtraction({ rollout_summary: "recap", rollout_slug: "slug" }, "v2")!
    expect(r.raw_memory).toBe("")
    expect(r.rollout_summary).toBe("recap")
    expect(r.rollout_slug).toBe("slug")
    expect(validateExtraction({ rollout_summary: "", rollout_slug: "x" }, "v2")).toBeNull()
    expect(validateExtraction({ raw_memory: "", rollout_summary: "rs", rollout_slug: "x" }, "v1")).toBeNull()
  })
})

describe("extractViaSubagent", () => {
  // Stub the plugin client; capture the prompt body and control what
  // session.prompt returns.
  function stubClient(promptResult: (body: any) => any): { getPromptBody: () => any; getCreateBody: () => any } {
    let capturedBody: any
    let capturedCreateBody: any
    const client = {
      session: {
        create: async (req: any) => {
          capturedCreateBody = req.body
          return { data: { id: "sub-1" } }
        },
        prompt: async (req: any) => {
          capturedBody = req.body
          return promptResult(req.body)
        },
        delete: async () => ({ data: {} }),
      },
      config: { get: async () => ({ data: {} }) },
    }
    setPluginInput({ client } as any)
    return {
      getPromptBody: () => capturedBody,
      getCreateBody: () => capturedCreateBody,
    }
  }
  afterEach(() => {
    setPluginInput({ client: undefined } as any)
    setSubSessionCreateTimeoutForTest()
    const { applyPluginOptions } = require("../src/index.js")
    applyPluginOptions({})
  })

  it("requests the extraction prompt and parses the text result", async () => {
    const captured = stubClient(() => ({
      data: {
        info: {},
        parts: [
          { type: "text", text: JSON.stringify({ raw_memory: "rm", rollout_summary: "rs", rollout_slug: "slug" }) },
        ],
      },
    }))
    const r = await extractViaSubagent("ses_1", "transcript", { cwd: "/x" })
    expect(r).toEqual({ raw_memory: "rm", rollout_summary: "rs", rollout_slug: "slug" })
    const body = captured.getPromptBody()
    expect(body.variant).toBe("low")
    expect(captured.getCreateBody().metadata).toEqual({ "opencode-codex-memory": true })
  })

  it("parses assistant text into the extraction result", async () => {
    stubClient(() => ({
      data: {
        info: {},
        parts: [{ type: "text", text: JSON.stringify({ raw_memory: "rm", rollout_summary: "rs", rollout_slug: "" }) }],
      },
    }))
    const r = await extractViaSubagent("ses_2", "transcript")
    expect(r?.raw_memory).toBe("rm")
    expect(r?.rollout_slug).toBeNull()
  })

  it("treats an all-empty object as a no-op", async () => {
    stubClient(() => ({
      data: {
        info: {},
        parts: [{ type: "text", text: JSON.stringify({ raw_memory: "", rollout_summary: "", rollout_slug: "" }) }],
      },
    }))
    expect(await extractViaSubagent("ses_3", "transcript")).toBeNull()
  })

  it("v2 requests a summary-only prompt and stores empty raw_memory", async () => {
    const { applyPluginOptions } = require("../src/index.js")
    const captured = stubClient(() => ({
      data: {
        info: {},
        parts: [{ type: "text", text: JSON.stringify({ rollout_summary: "v2 recap", rollout_slug: "v2-slug" }) }],
      },
    }))
    try {
      applyPluginOptions({ version: "v2" })
      const r = await extractViaSubagent("ses_v2", "transcript", { cwd: "/x" })
      expect(r).toEqual({ raw_memory: "", rollout_summary: "v2 recap", rollout_slug: "v2-slug" })
      const body = captured.getPromptBody()
      expect(body.system).toContain("Write task history, not a user profile")
      expect(body.parts[0].text).toContain("session_primary_git_branch_hint: unknown")
    } finally {
      applyPluginOptions({})
    }
  })

  it("passes a resolved session branch into the v2 extraction prompt", async () => {
    const { applyPluginOptions } = require("../src/index.js")
    const captured = stubClient(() => ({
      data: {
        info: {},
        parts: [{ type: "text", text: JSON.stringify({ rollout_summary: "v2 recap", rollout_slug: "v2-slug" }) }],
      },
    }))
    try {
      applyPluginOptions({ version: "v2" })
      await extractViaSubagent("ses_v2_branch", "transcript", { cwd: "/x", branch: "feature/memory" })
      expect(captured.getPromptBody().parts[0].text).toContain("session_primary_git_branch_hint: feature/memory")
    } finally {
      applyPluginOptions({})
    }
  })

  it("rejects an HTTP-success response whose assistant message contains an error", async () => {
    stubClient(() => ({
      data: {
        info: { error: { name: "ProviderAuthError", data: { message: "expired key" } } },
        parts: [
          {
            type: "text",
            text: JSON.stringify({ raw_memory: "partial", rollout_summary: "partial", rollout_slug: "partial" }),
          },
        ],
      },
    }))
    expect(extractViaSubagent("ses_error", "transcript")).rejects.toThrow("ProviderAuthError")
  })

  it("bounds a stalled session.create", async () => {
    let createSignal: AbortSignal | undefined
    setPluginInput({
      client: {
        session: {
          create: async (req: { signal?: AbortSignal }) => {
            createSignal = req.signal
            return new Promise(() => {})
          },
        },
        config: { get: async () => ({ data: {} }) },
      },
    } as any)
    setSubSessionCreateTimeoutForTest(20)
    await expect(extractViaSubagent("ses_create_hang", "transcript")).rejects.toThrow("session.create timed out")
    expect(createSignal?.aborted).toBe(true)
  })

  it("aborts the sub-session when the prompt times out", async () => {
    const aborted: string[] = []
    const deleted: string[] = []
    const client = {
      session: {
        create: async () => ({ data: { id: "sub-timeout" } }),
        prompt: async () => new Promise(() => {}), // never resolves
        abort: async function (this: unknown, req: { path: { id: string } }) {
          if (this !== client.session) throw new Error("abort called without its SDK receiver")
          aborted.push(req.path.id)
          return { data: {} }
        },
        delete: async (req: { path: { id: string } }) => {
          deleted.push(req.path.id)
          return { data: {} }
        },
      },
      config: { get: async () => ({ data: {} }) },
    }
    setPluginInput({ client } as any)
    // Typed, not message-matched: the abort branch keys on the class.
    await expect(extractViaSubagent("ses_timeout", "transcript", { timeoutMs: 30 })).rejects.toBeInstanceOf(
      SubagentTimeoutError,
    )
    expect(aborted).toEqual(["sub-timeout"])
    // finally still deletes
    expect(deleted).toEqual(["sub-timeout"])
  })

  it("forwards extraction cancellation to the host prompt request", async () => {
    let promptSignal: AbortSignal | undefined
    const controller = new AbortController()
    setPluginInput({
      client: {
        session: {
          create: async () => ({ data: { id: "sub-signal" } }),
          prompt: async (req: { signal?: AbortSignal }) => {
            promptSignal = req.signal
            return new Promise(() => {})
          },
          abort: async () => ({ data: {} }),
          delete: async () => ({ data: {} }),
        },
        config: { get: async () => ({ data: {} }) },
      },
    } as any)
    const running = extractViaSubagent("ses_signal", "transcript", { model: "acme/m1", signal: controller.signal })
    for (let i = 0; i < 100 && !promptSignal; i++) await new Promise((resolve) => setTimeout(resolve, 1))
    expect(promptSignal).toBeDefined()
    controller.abort()
    await expect(running).rejects.toBeInstanceOf(SubagentCancelledError)
    expect(promptSignal?.aborted).toBe(true)
  })

  it("does not abort when the failure is not a timeout", async () => {
    const aborted: string[] = []
    setPluginInput({
      client: {
        session: {
          create: async () => ({ data: { id: "sub-err" } }),
          prompt: async () => ({ data: { info: { error: { name: "ProviderAuthError" } } } }),
          abort: async (req: { path: { id: string } }) => {
            aborted.push(req.path.id)
            return { data: {} }
          },
          delete: async () => ({ data: {} }),
        },
        config: { get: async () => ({ data: {} }) },
      },
    } as any)
    await expect(extractViaSubagent("ses_err", "transcript")).rejects.toThrow("ProviderAuthError")
    // The request already settled — aborting would be a pointless extra call.
    expect(aborted).toEqual([])
  })

  it("does not let a stalled abort hide the original prompt timeout", async () => {
    let abortSignal: AbortSignal | undefined
    const deleted: string[] = []
    setPluginInput({
      client: {
        session: {
          create: async () => ({ data: { id: "sub-stalled-abort" } }),
          prompt: async () => new Promise(() => {}),
          abort: async (req: { signal?: AbortSignal }) => {
            abortSignal = req.signal
            return new Promise(() => {})
          },
          delete: async (req: { path: { id: string } }) => {
            deleted.push(req.path.id)
            return { data: {} }
          },
        },
        config: { get: async () => ({ data: {} }) },
      },
    } as any)

    await expect(extractViaSubagent("ses_stalled_abort", "transcript", { timeoutMs: 20 })).rejects.toBeInstanceOf(
      SubagentTimeoutError,
    )
    expect(abortSignal?.aborted).toBe(true)
    await Promise.resolve()
    expect(deleted).toEqual(["sub-stalled-abort"])
  })

  it("cancels extract on plugin dispose via pluginShutdownSignal", async () => {
    resetPluginLifecycle()
    const aborted: string[] = []
    const deleted: string[] = []
    setPluginInput({
      client: {
        session: {
          create: async () => ({ data: { id: "sub-extract-dispose" } }),
          prompt: async () => {
            beginPluginShutdown()
            return new Promise(() => {})
          },
          abort: async (req: { path: { id: string } }) => {
            aborted.push(req.path.id)
            return { data: {} }
          },
          delete: async (req: { path: { id: string } }) => {
            deleted.push(req.path.id)
            return { data: {} }
          },
        },
        config: { get: async () => ({ data: {} }) },
      },
    } as any)

    await expect(extractViaSubagent("ses_dispose", "transcript")).rejects.toBeInstanceOf(SubagentCancelledError)
    expect(aborted).toEqual(["sub-extract-dispose"])
    expect(deleted).toEqual(["sub-extract-dispose"])
    resetPluginLifecycle()
  })
})

describe("memory sub-session directory", () => {
  afterEach(() => setPluginInput({ client: undefined } as any))

  it("anchors sub-sessions on the memory root, not a possibly-deleted project cwd", async () => {
    const { memoryRoot } = await import("../src/paths.js")
    const seen: Array<{ query?: { directory?: string } }> = []
    setPluginInput({
      directory: "/private/tmp/oc space test-missing-definitely",
      client: {
        session: {
          create: async (req: { query?: { directory?: string } }) => {
            seen.push(req)
            return { data: { id: "sub-dir" } }
          },
          prompt: async () => ({ data: { info: {}, parts: [{ type: "text", text: "done" }] } }),
          delete: async () => ({ data: {} }),
        },
        config: { get: async () => ({ data: {} }) },
      },
    } as any)
    await consolidateViaSubagent("/tmp/does-not-matter", "phase2_workspace_diff.md")
    expect(seen).toHaveLength(1)
    expect(seen[0].query?.directory).toBe(memoryRoot())
  })

  it("pins consolidation reasoning to variant medium", async () => {
    let variant: string | undefined
    setPluginInput({
      client: {
        session: {
          create: async () => ({ data: { id: "sub-variant" } }),
          prompt: async (req: { body: { variant?: string } }) => {
            variant = req.body.variant
            return { data: { info: {}, parts: [{ type: "text", text: "done" }] } }
          },
          delete: async () => ({ data: {} }),
        },
        config: { get: async () => ({ data: {} }) },
      },
    } as any)
    await consolidateViaSubagent("/tmp/does-not-matter", "phase2_workspace_diff.md")
    expect(variant).toBe("medium")
  })
})

describe("reasoning variant fallback", () => {
  afterEach(() => {
    setPluginInput({ client: undefined } as any)
    setProviderListTimeoutForTest()
  })

  function stubWithProviders(
    all: Array<{ id: string; models: Record<string, { variants?: Record<string, unknown> }> }>,
    opts?: { model?: string; extract?: boolean },
  ) {
    let variant: string | undefined
    setPluginInput({
      client: {
        session: {
          create: async () => ({ data: { id: "sub-variant-fb" } }),
          prompt: async (req: { body: { variant?: string } }) => {
            variant = req.body.variant
            return {
              data: opts?.extract
                ? {
                    info: {},
                    parts: [
                      {
                        type: "text",
                        text: JSON.stringify({ raw_memory: "rm", rollout_summary: "rs", rollout_slug: "s" }),
                      },
                    ],
                  }
                : { info: {}, parts: [{ type: "text", text: "done" }] },
            }
          },
          delete: async () => ({ data: {} }),
        },
        config: { get: async () => ({ data: {} }) },
        provider: { list: async () => ({ data: { all } }) },
      },
    } as any)
    return {
      variant: () => variant,
      model: opts?.model,
    }
  }

  it("keeps extract low when the model lists it", async () => {
    const cap = stubWithProviders(
      [{ id: "xai", models: { "grok-4.6": { variants: { low: {}, medium: {}, high: {}, xhigh: {} } } } }],
      { extract: true, model: "xai/grok-4.6" },
    )
    await extractViaSubagent("ses_v", "transcript", { model: cap.model })
    expect(cap.variant()).toBe("low")
  })

  it("maps extract low to high when the model only lists high/max", async () => {
    const cap = stubWithProviders(
      [{ id: "ollama-cloud", models: { "deepseek-v4-flash": { variants: { high: {}, max: {} } } } }],
      { extract: true, model: "ollama-cloud/deepseek-v4-flash" },
    )
    await extractViaSubagent("ses_v", "transcript", { model: cap.model })
    expect(cap.variant()).toBe("high")
  })

  it("maps consolidate medium to high on high/max-only models", async () => {
    const cap = stubWithProviders(
      [{ id: "ollama-cloud", models: { "deepseek-v4-flash": { variants: { high: {}, max: {} } } } }],
      { model: "ollama-cloud/deepseek-v4-flash" },
    )
    await consolidateViaSubagent("/tmp/x", "phase2_workspace_diff.md", cap.model)
    expect(cap.variant()).toBe("high")
  })

  it("omits the pin when the model lists no effort variants", async () => {
    const cap = stubWithProviders([{ id: "mistral", models: { "codestral-latest": { variants: {} } } }], {
      extract: true,
      model: "mistral/codestral-latest",
    })
    await extractViaSubagent("ses_v", "transcript", { model: cap.model })
    expect(cap.variant()).toBeUndefined()
  })

  it("keeps the Codex pin when provider.list fails", async () => {
    let variant: string | undefined
    setPluginInput({
      client: {
        session: {
          create: async () => ({ data: { id: "sub-variant-err" } }),
          prompt: async (req: { body: { variant?: string } }) => {
            variant = req.body.variant
            return { data: { info: {}, parts: [{ type: "text", text: "done" }] } }
          },
          delete: async () => ({ data: {} }),
        },
        config: { get: async () => ({ data: {} }) },
        provider: { list: async () => ({ error: { message: "nope" } }) },
      },
    } as any)
    await consolidateViaSubagent("/tmp/x", "phase2_workspace_diff.md", "xai/grok-4.6")
    expect(variant).toBe("medium")
  })
})

describe("consolidateViaSubagent shutdown (codex phase2.rs shutdown-before-finish)", () => {
  afterEach(() => setPluginInput({ client: undefined } as any))

  function stubConsolidationClient(deleteImpl: () => Promise<any>, promptImpl?: () => Promise<any>) {
    setPluginInput({
      client: {
        session: {
          create: async () => ({ data: { id: "sub-consolidate" } }),
          prompt: promptImpl ?? (async () => ({ data: { info: {}, parts: [{ type: "text", text: "done" }] } })),
          delete: deleteImpl,
        },
        config: { get: async () => ({ data: {} }) },
      },
    } as any)
  }

  it("resolves only after the sub-session is closed", async () => {
    const order: string[] = []
    stubConsolidationClient(async () => {
      order.push("delete")
      return { data: {} }
    })
    await consolidateViaSubagent("/tmp/does-not-matter", "phase2_workspace_diff.md")
    order.push("returned")
    expect(order).toEqual(["delete", "returned"])
  })

  it("throws SubagentShutdownError when the delete call fails", async () => {
    stubConsolidationClient(async () => ({ error: { message: "boom" } }))
    await expect(consolidateViaSubagent("/tmp/does-not-matter", "phase2_workspace_diff.md")).rejects.toBeInstanceOf(
      SubagentShutdownError,
    )
  })

  it("bounds a stalled consolidation-session delete", async () => {
    stubConsolidationClient(async () => new Promise(() => {}))
    const started = Date.now()
    await expect(consolidateViaSubagent("/tmp/does-not-matter", "phase2_workspace_diff.md")).rejects.toBeInstanceOf(
      SubagentShutdownError,
    )
    expect(Date.now() - started).toBeLessThan(11_000)
  }, 12_000)

  it("refreshes configured model defaults when the plugin client changes", async () => {
    const seen: string[] = []
    const install = (smallModel: string) =>
      setPluginInput({
        client: {
          session: {
            create: async () => ({ data: { id: `sub-${smallModel}` } }),
            prompt: async (req: any) => {
              seen.push(`${req.body.model.providerID}/${req.body.model.modelID}`)
              return {
                data: {
                  info: {},
                  parts: [
                    {
                      type: "text",
                      text: JSON.stringify({ raw_memory: "rm", rollout_summary: "rs", rollout_slug: "" }),
                    },
                  ],
                },
              }
            },
            delete: async () => ({ data: {} }),
          },
          config: { get: async () => ({ data: { small_model: smallModel } }) },
        },
      } as any)

    install("provider/first")
    await extractViaSubagent("ses_first", "transcript")
    install("provider/second")
    await extractViaSubagent("ses_second", "transcript")
    expect(seen).toEqual(["provider/first", "provider/second"])
  })

  it("lets a failed shutdown outrank the prompt failure", async () => {
    stubConsolidationClient(
      async () => {
        throw new Error("delete exploded")
      },
      async () => ({ data: { info: { error: { name: "ProviderAuthError" } } } }),
    )
    // codex returns early on shutdown failure regardless of the agent status:
    // an agent that may still be alive must keep the lease, not fail the job.
    await expect(consolidateViaSubagent("/tmp/does-not-matter", "phase2_workspace_diff.md")).rejects.toBeInstanceOf(
      SubagentShutdownError,
    )
  })

  it("still surfaces the prompt failure when the shutdown succeeds", async () => {
    stubConsolidationClient(
      async () => ({ data: {} }),
      async () => ({ data: { info: { error: { name: "ProviderAuthError" } } } }),
    )
    await expect(consolidateViaSubagent("/tmp/does-not-matter", "phase2_workspace_diff.md")).rejects.toThrow(
      "ProviderAuthError",
    )
  })

  it("aborts and closes the consolidation session when its owner cancels", async () => {
    const calls: string[] = []
    const controller = new AbortController()
    setPluginInput({
      client: {
        session: {
          create: async () => ({ data: { id: "sub-consolidate-cancel" } }),
          prompt: async () => new Promise(() => {}),
          abort: async (req: { path: { id: string } }) => {
            calls.push(`abort:${req.path.id}`)
            return { data: {} }
          },
          delete: async (req: { path: { id: string } }) => {
            calls.push(`delete:${req.path.id}`)
            return { data: {} }
          },
        },
        config: { get: async () => ({ data: {} }) },
      },
    } as any)

    const running = consolidateViaSubagent(
      "/tmp/does-not-matter",
      "phase2_workspace_diff.md",
      undefined,
      controller.signal,
    )
    await Promise.resolve()
    controller.abort()
    await expect(running).rejects.toBeInstanceOf(SubagentCancelledError)
    expect(calls).toEqual(["abort:sub-consolidate-cancel", "delete:sub-consolidate-cancel"])
  })
})

describe("model fallback chain", () => {
  const QUOTA = {
    data: { info: { error: { name: "APIError", data: { message: "You have exceeded your monthly quota" } } } },
  }
  const AUTH = { data: { info: { error: { name: "ProviderAuthError", data: { message: "expired key" } } } } }
  const EXTRACTED = {
    data: {
      info: {},
      parts: [{ type: "text", text: JSON.stringify({ raw_memory: "rm", rollout_summary: "rs", rollout_slug: "s" }) }],
    },
  }
  const CONSOLIDATED = { data: { info: {}, parts: [{ type: "text", text: "done" }] } }

  beforeEach(() => {
    resetRateLimitForTest()
    resetDiagnosticsForTest()
  })
  afterEach(() => {
    setPluginInput({ client: undefined } as any)
    resetRateLimitForTest()
    resetDiagnosticsForTest()
  })

  /** Each prompt gets the reply mapped to its model; records create/prompt/delete order. */
  function stubChain(replies: Record<string, (() => unknown) | unknown>, opts: { deleteFails?: boolean } = {}) {
    const calls: string[] = []
    let created = 0
    setPluginInput({
      client: {
        session: {
          create: async () => {
            const id = `sub-${created++}`
            calls.push(`create:${id}`)
            return { data: { id } }
          },
          prompt: async (req: any) => {
            const model = `${req.body.model.providerID}/${req.body.model.modelID}`
            calls.push(`prompt:${req.path.id}:${model}`)
            const reply = replies[model]
            return typeof reply === "function" ? reply() : reply
          },
          abort: async () => ({ data: {} }),
          delete: async (req: any) => {
            calls.push(`delete:${req.path.id}`)
            return opts.deleteFails ? { error: { message: "delete failed" } } : { data: {} }
          },
        },
        config: { get: async () => ({ data: {} }) },
      },
    } as any)
    return calls
  }

  it("falls back after a quota error and backs off only the exhausted model", async () => {
    const calls = stubChain({ "copilot/auto": QUOTA, "go/flash": EXTRACTED })
    const r = await extractViaSubagent("ses_fb", "transcript", { model: "copilot/auto, go/flash" })
    expect(r?.raw_memory).toBe("rm")
    expect(calls.filter((c) => c.startsWith("prompt"))).toEqual(["prompt:sub-0:copilot/auto", "prompt:sub-1:go/flash"])
    expect(isProviderCapacityBlocked("phase1", "copilot/auto")).toBe(true)
    expect(isProviderCapacityBlocked("phase1", "go/flash")).toBe(false)
    expect(isProviderCapacityBlocked("phase1", "copilot/auto, go/flash")).toBe(false)
    expect(getRecentDiagnostics().map((e) => e.message)).toEqual([
      "extraction model copilot/auto failed (quota/rate limit): sub-agent prompt failed (APIError): You have exceeded your monthly quota; falling back to go/flash",
    ])

    // The next job skips the backed-off model instead of paying for another failure.
    calls.length = 0
    await extractViaSubagent("ses_fb2", "transcript", { model: "copilot/auto, go/flash" })
    expect(calls.filter((c) => c.startsWith("prompt"))).toEqual(["prompt:sub-2:go/flash"])
  })

  it("falls back after a non-quota failure in a fresh helper session", async () => {
    const calls = stubChain({ "a/one": AUTH, "b/two": EXTRACTED })
    await extractViaSubagent("ses_auth", "transcript", { model: "a/one,b/two" })
    expect(calls.filter((c) => c.startsWith("create") || c.startsWith("prompt"))).toEqual([
      "create:sub-0",
      "prompt:sub-0:a/one",
      "create:sub-1",
      "prompt:sub-1:b/two",
    ])
    expect(isProviderCapacityBlocked("phase1", "a/one")).toBe(false)
  })

  it("refits multibyte input for the fallback model's smaller input window", async () => {
    const sizes: number[] = []
    setPluginInput({
      client: {
        provider: {
          list: async () => ({
            data: {
              all: [
                {
                  id: "p",
                  models: {
                    large: { limit: { context: 100000 } },
                    small: { limit: { context: 100000, input: 16000 } },
                  },
                },
              ],
            },
          }),
        },
        session: {
          create: async () => ({ data: { id: "sub-size" } }),
          delete: async () => ({}),
          prompt: async ({ body }: any) => {
            const text = body.parts[0].text
            expect(text).toContain("HEAD")
            expect(text).toContain("TAIL")
            expect(text).not.toContain("\uFFFD")
            sizes.push(Buffer.byteLength(text + body.system))
            return sizes.length === 1 ? AUTH : EXTRACTED
          },
        },
      },
    } as any)
    await extractViaSubagent("ses_budget", "HEAD" + "界".repeat(150000) + "TAIL", { model: "p/large,p/small" })
    expect(sizes).toHaveLength(2)
    expect(sizes[0]).toBeGreaterThan(sizes[1] * 3)
    expect(sizes[1]).toBeLessThan(16000 * 0.7 * 4)
  })

  it("falls back when a model returns unusable extraction output", async () => {
    stubChain({
      "a/one": { data: { info: {}, parts: [{ type: "text", text: "no json here" }] } },
      "b/two": EXTRACTED,
    })
    expect((await extractViaSubagent("ses_bad", "transcript", { model: "a/one, b/two" }))?.rollout_summary).toBe("rs")
  })

  it("reports quota only when every attempted model ran out", async () => {
    stubChain({ "a/one": QUOTA, "b/two": QUOTA })
    await expect(extractViaSubagent("ses_q", "transcript", { model: "a/one, b/two" })).rejects.toBeInstanceOf(
      ProviderCapacityError,
    )
    expect(isProviderCapacityBlocked("phase1", "a/one, b/two")).toBe(true)

    // Every model in backoff: no model call at all.
    const calls = stubChain({ "a/one": EXTRACTED, "b/two": EXTRACTED })
    await expect(extractViaSubagent("ses_q2", "transcript", { model: "a/one, b/two" })).rejects.toBeInstanceOf(
      ProviderCapacityError,
    )
    expect(calls).toEqual([])
  })

  it("surfaces the first non-quota failure when the chain mixes failures", async () => {
    stubChain({ "a/one": QUOTA, "b/two": AUTH, "c/three": QUOTA })
    const err = await extractViaSubagent("ses_mix", "transcript", { model: "a/one, b/two, c/three" }).catch((e) => e)
    expect(err).not.toBeInstanceOf(ProviderCapacityError)
    expect(String(err)).toContain("ProviderAuthError")
    expect(isProviderCapacityBlocked("phase1", "a/one")).toBe(true)
    expect(isProviderCapacityBlocked("phase1", "c/three")).toBe(true)
  })

  it("shares one deadline: a timed-out model ends the chain", async () => {
    const calls = stubChain({ "a/one": () => new Promise(() => {}), "b/two": EXTRACTED })
    await expect(
      extractViaSubagent("ses_slow", "transcript", { model: "a/one, b/two", timeoutMs: 30 }),
    ).rejects.toBeInstanceOf(SubagentTimeoutError)
    expect(calls.some((c) => c.includes("b/two"))).toBe(false)
  })

  it("does not fall back after cancellation", async () => {
    const controller = new AbortController()
    const calls = stubChain({
      "a/one": () => {
        controller.abort()
        return new Promise(() => {})
      },
      "b/two": EXTRACTED,
    })
    await expect(
      extractViaSubagent("ses_cancel", "transcript", { model: "a/one, b/two", signal: controller.signal }),
    ).rejects.toBeInstanceOf(SubagentCancelledError)
    expect(calls.some((c) => c.includes("b/two"))).toBe(false)
  })

  it("closes the failed consolidator before the fallback model starts", async () => {
    const calls = stubChain({ "a/one": QUOTA, "b/two": CONSOLIDATED })
    await consolidateViaSubagent("/tmp/x", "phase2_workspace_diff.md", "a/one, b/two")
    expect(calls).toEqual([
      "create:sub-0",
      "prompt:sub-0:a/one",
      "delete:sub-0",
      "create:sub-1",
      "prompt:sub-1:b/two",
      "delete:sub-1",
    ])
    expect(isProviderCapacityBlocked("phase2", "a/one")).toBe(true)
    expect(getRecentDiagnostics().at(-1)?.kind).toBe("phase2")
  })

  it("never starts a second consolidator while the first may still be alive", async () => {
    const calls = stubChain({ "a/one": AUTH, "b/two": CONSOLIDATED }, { deleteFails: true })
    await expect(consolidateViaSubagent("/tmp/x", "phase2_workspace_diff.md", "a/one, b/two")).rejects.toBeInstanceOf(
      SubagentShutdownError,
    )
    expect(calls.some((c) => c.includes("b/two"))).toBe(false)
  })
})

function cleanupListClient(
  sessions: unknown[],
  extras?: {
    delete?: (req: { path: { id: string } }) => Promise<unknown>
    get?: () => Promise<unknown>
    hangList?: boolean
    seen?: { url?: string; query?: unknown }
    list?: (opts: { url?: string; query?: Record<string, unknown> }) => Promise<unknown>
  },
) {
  return {
    _client: {
      get:
        extras?.list ??
        (extras?.hangList
          ? async () => new Promise(() => {})
          : async (opts: { url?: string; query?: unknown }) => {
              if (extras?.seen) {
                extras.seen.url = opts.url
                extras.seen.query = opts.query
              }
              return { data: sessions }
            }),
    },
    session: {
      delete: extras?.delete ?? (async () => ({ data: {} })),
      get: extras?.get ?? (async () => ({ error: { name: "NotFound" }, response: { status: 404 } })),
    },
  }
}

describe("cleanupOldSubSessions", () => {
  afterEach(() => {
    setStaleDeleteBatchTimeoutForTest()
    setPluginInput({ client: undefined } as any)
  })

  it("reseeds isMemorySubSession for live codex-memory-* sessions", async () => {
    // Simulate a plugin reload: Set is empty, but live sub-sessions remain.
    expect(isMemorySubSession("sub-live")).toBe(false)
    const seen: { url?: string; query?: unknown } = {}
    setPluginInput({
      client: cleanupListClient(
        [
          {
            id: "sub-live",
            title: "codex-memory-consolidate",
            metadata: { "opencode-codex-memory": true },
            time: { created: Date.now() },
          },
          {
            id: "sub-old",
            title: "codex-memory-extract-ses_old123",
            metadata: { "opencode-codex-memory": true },
            time: { created: Date.now() - 120 * 60 * 1000 },
          },
          { id: "user-ses", title: "normal chat", time: { created: Date.now() } },
        ],
        { seen },
      ),
    } as any)
    await cleanupOldSubSessions(90)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(seen.url).toBe("/experimental/session")
    expect(seen.query).toEqual({
      roots: true,
      limit: SCAN_LIMIT,
      directory: "",
      search: "codex-memory-",
    })
    expect(isMemorySubSession("sub-live")).toBe(true)
    // Old one was deleted and removed from the set.
    expect(isMemorySubSession("sub-old")).toBe(false)
    expect(isMemorySubSession("user-ses")).toBe(false)
  })

  it("reseeds legacy sub-sessions without allowing their titles to authorize deletion", async () => {
    const deleted: string[] = []
    setPluginInput({
      client: cleanupListClient(
        [
          {
            id: "legacy-live",
            title: "codex-memory-extract-ses_legacy123",
            time: { created: Date.now() - 120 * 60 * 1000 },
          },
        ],
        {
          delete: async (req: { path: { id: string } }) => {
            deleted.push(req.path.id)
            return { data: {} }
          },
        },
      ),
    } as any)

    await cleanupOldSubSessions(90)
    expect(isMemorySubSession("legacy-live")).toBe(true)
    expect(deleted).toEqual([])
  })

  it("does not block startup on stale sub-session deletion", async () => {
    setPluginInput({
      client: cleanupListClient(
        [
          {
            id: "stale-delete",
            title: "codex-memory-consolidate",
            metadata: { "opencode-codex-memory": true },
            time: { created: Date.now() - 120 * 60 * 1000 },
          },
        ],
        { delete: async () => new Promise(() => {}) },
      ),
    } as any)

    const started = Date.now()
    await cleanupOldSubSessions(90)
    expect(Date.now() - started).toBeLessThan(500)
    expect(isMemorySubSession("stale-delete")).toBe(true)
  })

  it("keeps ownership when stale sub-session deletion fails", async () => {
    setPluginInput({
      client: cleanupListClient(
        [
          {
            id: "failed-delete",
            title: "codex-memory-consolidate",
            metadata: { "opencode-codex-memory": true },
            time: { created: Date.now() - 120 * 60 * 1000 },
          },
        ],
        { delete: async () => ({ error: { message: "busy" } }) },
      ),
    } as any)

    await cleanupOldSubSessions(90)
    await Promise.resolve()
    expect(isMemorySubSession("failed-delete")).toBe(true)
  })

  it("keeps ownership when OpenCode reports deletion success but the session survives", async () => {
    setPluginInput({
      client: cleanupListClient(
        [
          {
            id: "false-success-delete",
            title: "codex-memory-consolidate",
            metadata: { "opencode-codex-memory": true },
            time: { created: Date.now() - 120 * 60 * 1000 },
          },
        ],
        {
          delete: async () => ({ data: true, response: { status: 200 } }),
          get: async () => ({ data: { id: "false-success-delete" }, response: { status: 200 } }),
        },
      ),
    } as any)

    await cleanupOldSubSessions(90)
    await Promise.resolve()
    await Promise.resolve()
    expect(isMemorySubSession("false-success-delete")).toBe(true)
  })

  it("does not claim or delete user forks that copied plugin metadata", async () => {
    const deleted: string[] = []
    setPluginInput({
      client: cleanupListClient(
        [
          {
            id: "forked-memory-session",
            title: "codex-memory-consolidate (fork #1)",
            metadata: { "opencode-codex-memory": true },
            time: { created: Date.now() - 120 * 60 * 1000 },
          },
        ],
        {
          delete: async (req: { path: { id: string } }) => {
            deleted.push(req.path.id)
            return { data: true }
          },
        },
      ),
    } as any)

    await cleanupOldSubSessions(90)
    expect(deleted).toEqual([])
    expect(isMemorySubSession("forked-memory-session")).toBe(false)
  })

  it("never treats a user-editable title as sub-session ownership", async () => {
    const deleted: string[] = []
    setPluginInput({
      client: cleanupListClient(
        [
          {
            id: "user-prefixed-title",
            title: "codex-memory-personal-notes",
            time: { created: Date.now() - 120 * 60 * 1000 },
          },
        ],
        {
          delete: async (req: { path: { id: string } }) => {
            deleted.push(req.path.id)
            return { data: {} }
          },
        },
      ),
    } as any)

    await cleanupOldSubSessions(90)
    expect(deleted).toEqual([])
    expect(isMemorySubSession("user-prefixed-title")).toBe(false)
  })

  it("bounds a stalled sub-session listing", async () => {
    setPluginInput({
      client: cleanupListClient([], { hangList: true }),
    } as any)

    const started = Date.now()
    await cleanupOldSubSessions(90, 20)
    expect(Date.now() - started).toBeLessThan(500)
  })

  it("paginates through sessions tied at the page boundary", async () => {
    const now = Date.now()
    const firstPage = Array.from({ length: SCAN_LIMIT }, (_, i) => ({
      id: `paged-live-${i}`,
      title: "codex-memory-consolidate",
      metadata: { "opencode-codex-memory": true },
      time: { created: now, updated: 1 },
    }))
    const queries: Record<string, unknown>[] = []
    const deleted: string[] = []
    setPluginInput({
      client: cleanupListClient([], {
        list: async (opts) => {
          queries.push(opts.query ?? {})
          if (opts.query?.cursor === undefined || opts.query?.limit === SCAN_LIMIT) {
            return { data: firstPage }
          }
          return {
            data: [
              ...firstPage,
              {
                id: "paged-old",
                title: "codex-memory-consolidate",
                metadata: { "opencode-codex-memory": true },
                time: { created: now - 120 * 60 * 1000, updated: 1 },
              },
            ],
          }
        },
        delete: async (req) => {
          deleted.push(req.path.id)
          return { data: {} }
        },
      }),
    } as any)

    await cleanupOldSubSessions(90)
    await Promise.resolve()
    await Promise.resolve()
    expect(queries).toHaveLength(3)
    expect(queries[0]).toMatchObject({ search: "codex-memory-" })
    expect(queries[1]).toMatchObject({ cursor: 2, limit: SCAN_LIMIT, search: "codex-memory-" })
    expect(queries[2]).toMatchObject({ cursor: 2, limit: SCAN_LIMIT * 2, search: "codex-memory-" })
    expect(deleted).toContain("paged-old")
  })

  it("limits concurrent stale-helper deletions", async () => {
    const now = Date.now()
    let active = 0
    let maxActive = 0
    let completed = 0
    const sessions = Array.from({ length: 20 }, (_, i) => ({
      id: `stale-batch-${i}`,
      title: "codex-memory-consolidate",
      metadata: { "opencode-codex-memory": true },
      time: { created: now - 120 * 60 * 1000, updated: now - i },
    }))
    setPluginInput({
      client: cleanupListClient(sessions, {
        delete: async () => {
          active++
          maxActive = Math.max(maxActive, active)
          await new Promise((resolve) => setTimeout(resolve, 1))
          active--
          completed++
          return { data: {} }
        },
      }),
    } as any)

    await cleanupOldSubSessions(90)
    for (let i = 0; i < 50 && completed < sessions.length; i++) {
      await new Promise((resolve) => setTimeout(resolve, 2))
    }
    expect(completed).toBe(sessions.length)
    expect(maxActive).toBeLessThanOrEqual(8)
  })

  it("bounds the detached stale-helper deletion batch", async () => {
    let calls = 0
    const now = Date.now()
    const sessions = Array.from({ length: 20 }, (_, i) => ({
      id: `stale-hung-${i}`,
      title: "codex-memory-consolidate",
      metadata: { "opencode-codex-memory": true },
      time: { created: now - 120 * 60 * 1000, updated: now - i },
    }))
    setPluginInput({
      client: cleanupListClient(sessions, {
        delete: async () => {
          calls++
          return new Promise(() => {})
        },
      }),
    } as any)
    setStaleDeleteBatchTimeoutForTest(20)

    await cleanupOldSubSessions(90)
    await new Promise((resolve) => setTimeout(resolve, 50))
    const stoppedAt = calls
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(stoppedAt).toBeLessThanOrEqual(8)
    expect(calls).toBe(stoppedAt)
  })
})
