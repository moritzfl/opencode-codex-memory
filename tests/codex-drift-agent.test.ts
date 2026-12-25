import { afterEach, describe, expect, spyOn, test } from "bun:test"
import {
  blockersOf,
  findingProblems,
  finishAudit,
  finishFix,
  nextSteps,
  reconcile,
  renderComment,
  runChecks,
  type Evidence,
  type Findings,
} from "../scripts/codex-drift-agent.js"
import { ageAuditComment, auditMarker } from "../scripts/codex-drift-automation.js"

const evidence: Evidence = {
  head: "c".repeat(40),
  baseRef: "a".repeat(40),
  upstreamRef: "b".repeat(40),
  commits: [{ sha: "d".repeat(40), subject: "feat(memories): add optional titles" }],
  paths: ["codex-rs/ext/memories/src/extension.rs", "codex-rs/other.ts"],
  watched: ["codex-rs/ext/memories/src/extension.rs"],
  files: ["src/index.ts", "tests/a.test.ts", "codex-map.yaml"],
}
const context = { repository: "owner/repo", runUrl: "https://example.test/run", model: "Test model" }
const findings: Findings = {
  verdict: "merge",
  summary: "Upstream only adds optional titles.",
  unverified: [],
  changes: [
    {
      title: "Optional titles",
      impact: "covered",
      meaning: "Titles flow through the port unchanged.",
      commits: ["ddddddd"],
      files: ["codex-rs/ext/memories/src/extension.rs"],
      local: ["src/index.ts"],
    },
  ],
}
const failing: Findings = {
  ...findings,
  verdict: "do not merge yet",
  summary: "Titles break the port.",
  changes: [
    {
      ...findings.changes[0],
      impact: "action",
      title: "Titles rejected",
      meaning: "An empty title fails local validation.",
      fix: "Allow empty strings.",
      why: "Upstream allows any string; local schema requires length.",
    },
  ],
}

let fetchSpy: ReturnType<typeof spyOn> | undefined
afterEach(() => fetchSpy?.mockRestore())

describe("findings validation", () => {
  test("accepts findings that cite real evidence and cover watched files", () => {
    expect(findingProblems(findings, evidence)).toEqual([])
  })

  test("rejects unknown commits, unchanged files and uncovered watched files", () => {
    const bad: Findings = {
      ...findings,
      changes: [
        {
          ...findings.changes[0],
          commits: ["eeeeeee"],
          files: ["codex-rs/nope.ts"],
        },
      ],
    }
    const problems = findingProblems(bad, evidence).join("\n")
    expect(problems).toContain("is not in the commits touching watched Codex paths")
    expect(problems).toContain("did not change in Codex upstream")
    expect(problems).toContain("codex-rs/ext/memories/src/extension.rs")
  })

  test("verdict must match the presence of action impacts", () => {
    expect(findingProblems({ ...findings, verdict: "do not merge yet" }, evidence).join()).toContain("exactly when")
  })
})

describe("rendering", () => {
  test("leads with the verdict and links each change to its source", () => {
    const body = renderComment(findings, evidence, [{ name: "Tests", ok: true, note: "3 passed, 0 skipped" }], context)
    expect(
      body.startsWith(`${auditMarker}\n<!-- audited:${evidence.head} -->\n\n## ✅ Drift audit: safe to merge`),
    ).toBe(true)
    expect(body).toContain("https://github.com/openai/codex/commit/" + "d".repeat(40))
    expect(body).toContain("**Checked:** ✅ Tests (3 passed, 0 skipped)")
    expect(body).toContain("Touches the port, and existing code already handles it")
    expect(body).not.toContain("Fix before merging")
  })

  test("what to fix comes first, and branch commits are explained under the verdict", () => {
    const body = renderComment(failing, evidence, [{ name: "Types", ok: false }], {
      ...context,
      commits: [
        {
          sha: "e".repeat(40),
          message: "Forward upstream error details\n\nError data was dropped, so limits were invisible.",
        },
      ],
    })
    expect(body).toContain("## ⛔ Drift audit: do not merge yet")
    expect(body.indexOf("**Types failed.**")).toBeLessThan(body.indexOf("**Titles rejected**"))
    expect(body).toContain("### Changes in this PR")
    expect(body).toContain("Error data was dropped")
    expect(body).not.toContain("chore: update Codex reference")
  })

  test("a failed check blocks even when findings say merge", () => {
    const body = renderComment(findings, evidence, [{ name: "Types", ok: false }], context)
    expect(body).toContain("## ⛔ Drift audit: do not merge yet\n\nA check failed")
  })

  test("checks a tree does not define are left out rather than failed", () => {
    expect(runChecks(".", {})).toEqual([])
  })
})

describe("aging", () => {
  test("an audit comment is collapsed once the branch moves on", () => {
    const body = renderComment(findings, evidence, [], context)
    expect(ageAuditComment(body, evidence.head)).toBe(body)
    const old = ageAuditComment(body, "f".repeat(40))
    expect(old).toContain("⚠️ Outdated audit of ccccccc: the branch has changed since")
    expect(ageAuditComment(old, "e".repeat(40))).toBe(old)
  })
})

/** A fake GitHub: one drift PR with commits, statuses and comments. */
function fakeGitHub(options: { draft?: boolean; head?: string } = {}) {
  const head = options.head ?? evidence.head
  const pull = {
    number: 7,
    node_id: "PR_7",
    state: "open",
    draft: options.draft ?? true,
    head: { sha: head, ref: "drift/codex-upstream", repo: { full_name: "owner/repo" } },
  }
  const state = {
    commits: [{ sha: head, commit: { message: "chore: update Codex reference abc123" } }] as {
      sha: string
      commit: { message: string }
    }[],
    statuses: {} as Record<string, { context: string; state: string; created_at: string; description?: string }[]>,
    comments: [] as { id: number; body: string; user: { login: string } }[],
    writes: [] as string[],
    dispatches: [] as { workflow: string; inputs: Record<string, string> }[],
    fixRuns: [] as string[],
  }
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (url: string, init: RequestInit = {}) => {
    const path = url.replace("https://api.github.com/", "").replace("repos/owner/repo/", "").split("?")[0]
    const sent = init.body ? JSON.parse(init.body as string) : undefined
    if ((init.method ?? "GET") === "GET") {
      if (path === "pulls") return Response.json([pull])
      if (path === "pulls/7") return Response.json(pull)
      if (path === "pulls/7/commits") return Response.json(state.commits)
      if (path === "issues/7/comments") return Response.json(state.comments)
      if (path.startsWith("actions/workflows/"))
        return Response.json({ workflow_runs: state.fixRuns.map((updated_at) => ({ updated_at })) })
      return Response.json(state.statuses[path.split("/")[1]] ?? [])
    }
    if (path === "graphql") {
      state.writes.push(/convertPullRequestToDraft/.test(sent.query) ? "draft" : "ready")
      return Response.json({})
    }
    const dispatched = /^actions\/workflows\/(.+)\/dispatches$/.exec(path)
    if (dispatched) {
      state.dispatches.push({ workflow: dispatched[1], inputs: sent.inputs })
      return new Response(null, { status: 204 })
    }
    if (path.startsWith("statuses/")) {
      const sha = path.split("/")[1]
      const status = { ...sent, created_at: new Date().toISOString() }
      state.statuses[sha] = [status, ...(state.statuses[sha] ?? [])]
      state.writes.push(`status ${sent.state}`)
    } else if (path === "pulls/7/requested_reviewers") state.writes.push(`review ${sent.reviewers}`)
    else if (path === "issues/7/comments")
      state.comments.push({ id: 1, body: sent.body, user: { login: "github-actions[bot]" } })
    else state.comments[0].body = sent.body
    return Response.json({ html_url: "url" })
  }) as never)
  return state
}

const audit = (result: Findings, state = evidence) => finishAudit("owner/repo", 7, result, state, [], context)
const failure = { context: "drift-audit", state: "failure", created_at: new Date().toISOString() }

describe("the loop", () => {
  test("a clean audit marks the PR ready and asks for the review", async () => {
    const github = fakeGitHub()
    expect((await audit(findings)).outcome).toBe("ready")
    expect(github.writes).toEqual(["status success", "ready", "review owner"])
    expect(github.dispatches).toEqual([])
    expect(github.comments[0].body).toContain(`## ✅ Drift audit: safe to merge\n\n${nextSteps.ready}`)
  })

  test("blockers go to the fix agent twice, then to the maintainer", async () => {
    const github = fakeGitHub()
    expect((await audit(failing)).outcome).toBe("fixing")
    expect(github.dispatches[0].workflow).toBe("drift-fix.lock.yml")
    expect(github.dispatches[0].inputs.head).toBe(evidence.head)
    expect(JSON.parse(github.dispatches[0].inputs.blockers)).toEqual(blockersOf(failing, []))
    const earlier = ["1".repeat(40), "2".repeat(40)]
    github.commits = [
      { sha: earlier[0], commit: { message: "chore: update Codex reference abc123" } },
      { sha: earlier[1], commit: { message: "Fix it" } },
      { sha: evidence.head, commit: { message: "Fix it better" } },
    ]
    for (const sha of earlier) github.statuses[sha] = [failure]
    github.writes.length = 0
    expect((await audit(failing)).outcome).toBe("stuck")
    expect(github.writes).toEqual(["status failure", "review owner"])
    expect(github.dispatches).toHaveLength(1)
    expect(github.comments[0].body).toContain(nextSteps.stuck)
  })

  test("an audit of a head the branch has left changes nothing but its own record", async () => {
    const github = fakeGitHub({ head: "f".repeat(40) })
    expect((await audit(failing)).outcome).toBe("outdated")
    expect(github.writes).toEqual(["status failure"])
    expect(github.dispatches).toEqual([])
    expect(github.comments[0].body).toContain("Outdated audit")
  })

  test("a fix that pushed nothing is handed to the maintainer", async () => {
    const github = fakeGitHub()
    await audit(failing)
    expect(await finishFix("owner/repo", 7, "f".repeat(40))).toBe("pushed")
    github.writes.length = 0
    expect(await finishFix("owner/repo", 7, evidence.head)).toBe("stuck")
    expect(github.writes).toEqual(["status failure", "review owner"])
    expect(github.comments[0].body).toContain(nextSteps.stuck)
  })

  test("every head without a verdict gets one audit, and a dead audit is retried", async () => {
    const github = fakeGitHub({ draft: false })
    github.comments.push({
      id: 1,
      body: renderComment(findings, { ...evidence, head: "a".repeat(40) }, [], context),
      user: { login: "github-actions[bot]" },
    })
    expect(await reconcile("owner/repo")).toEqual([7])
    expect(github.writes).toEqual(["draft", "status pending"])
    expect(github.comments[0].body).toContain("Outdated audit")
    expect(github.dispatches).toEqual([{ workflow: "drift-audit.lock.yml", inputs: { pull_request: "7" } }])
    expect(await reconcile("owner/repo")).toEqual([])
    const later = () => Date.now() + 2 * 60 * 60_000
    expect(await reconcile("owner/repo", later())).toEqual([7])
    expect(await reconcile("owner/repo", later())).toEqual([7])
    github.writes.length = 0
    expect(await reconcile("owner/repo", later())).toEqual([])
    expect(github.writes).toEqual(["status error", "review owner"])
  })

  test("a fix run that pushed nothing is handed over by the reconciler", async () => {
    const github = fakeGitHub({ draft: false })
    await audit(failing)
    github.writes.length = 0
    expect(await reconcile("owner/repo")).toEqual([])
    expect(github.writes).toEqual([])
    github.fixRuns = [new Date(Date.now() + 60_000).toISOString()]
    expect(await reconcile("owner/repo")).toEqual([])
    expect(github.writes).toEqual(["status failure", "review owner"])
    expect(github.comments[0].body).toContain(nextSteps.stuck)
  })
})
