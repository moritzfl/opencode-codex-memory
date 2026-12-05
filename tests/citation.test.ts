import { describe, expect, it } from "bun:test"
import { parseCitations, extractCitedSessionIds, stripCitations, hasCitationMarkup } from "../src/citation.js"

const SAMPLE = `Here is an answer from memory.

<memory-citation>
<citation_entries>session-1,session-2</citation_entries>
</memory-citation>`

const MULTI = `First answer.

<memory-citation>
<citation_entries>abc-1</citation_entries>
</memory-citation>

Second answer.

<memory-citation>
<citation_entries> def-2 , def-3 </citation_entries>
</memory-citation>`

const NONE = `No memory used here.`

const RICH = `The build command is bun run build.

<memory-citation>
<citation_entries>
MEMORY.md:12-14|note=[build command for the api service]
rollout_summaries/2026-02-17T21-23-02-ln3m-example.md:10-12|note=[weekly report format]
</citation_entries>
<session_ids>
ses_abc123
ses_def456
ses_abc123
</session_ids>
</memory-citation>`

const FENCED = `The build command is bun run build.

\`\`\`memory-citation
MEMORY.md:12-14|note=build command for the api service
rollout_summaries/2026-02-17T21-23-02-ln3m-example.md:10-12|note=[weekly report format]
sessions: ses_abc123 ses_def456, ses_abc123
\`\`\``

describe("parseCitations (fenced format)", () => {
  it("parses entries, optional note brackets, and the sessions line", () => {
    const r = parseCitations(FENCED)
    expect(r.length).toBe(1)
    expect(r[0].entries).toEqual([
      { path: "MEMORY.md", lineStart: 12, lineEnd: 14, note: "build command for the api service" },
      {
        path: "rollout_summaries/2026-02-17T21-23-02-ln3m-example.md",
        lineStart: 10,
        lineEnd: 12,
        note: "weekly report format",
      },
    ])
    expect(r[0].sessionIds).toEqual(["ses_abc123", "ses_def456"])
  })

  it("strips the fenced block from the reply", () => {
    expect(stripCitations(FENCED)).toBe("The build command is bun run build.")
    expect(hasCitationMarkup(FENCED)).toBe(true)
    expect(hasCitationMarkup(NONE)).toBe(false)
  })

  it("ignores an empty fence", () => {
    expect(parseCitations("x\n```memory-citation\n\n```")).toEqual([])
  })

  it("requires a complete matching Markdown fence", () => {
    const valid = "````memory-citation\nsessions: ses_long\n````"
    expect(parseCitations(valid)[0].sessionIds).toEqual(["ses_long"])
    expect(stripCitations(valid)).toBe("")

    const malformed = "inline ```memory-citation\nsessions: ses_bad\n```not-a-close"
    expect(parseCitations(malformed)).toEqual([])
    expect(stripCitations(malformed)).toBe(malformed)
  })

  it("guards mixed-case citation fences", () => {
    const mixed = "```Memory-Citation\nsessions: ses_mixed\n```"
    expect(hasCitationMarkup(mixed)).toBe(true)
    expect(extractCitedSessionIds(mixed)).toEqual(["ses_mixed"])
  })
})

describe("parseCitations (rich format)", () => {
  it("rejects XML entries without |note=[...] brackets", () => {
    const text = `<memory-citation>
<citation_entries>
MEMORY.md:1-2|note=no brackets
</citation_entries>
<session_ids>
ses_abc123
</session_ids>
</memory-citation>`
    const r = parseCitations(text)
    expect(r.length).toBe(1)
    expect(r[0].entries).toEqual([])
    expect(r[0].sessionIds).toEqual(["ses_abc123"])
  })

  it("parses citation entries with paths, line ranges, and notes", () => {
    const r = parseCitations(RICH)
    expect(r.length).toBe(1)
    expect(r[0].entries).toEqual([
      { path: "MEMORY.md", lineStart: 12, lineEnd: 14, note: "build command for the api service" },
      {
        path: "rollout_summaries/2026-02-17T21-23-02-ln3m-example.md",
        lineStart: 10,
        lineEnd: 12,
        note: "weekly report format",
      },
    ])
  })

  it("parses and dedupes session ids from the session_ids block", () => {
    expect(parseCitations(RICH)[0].sessionIds).toEqual(["ses_abc123", "ses_def456"])
  })

  it("accepts an empty session_ids block", () => {
    const text = `<memory-citation>\n<citation_entries>\nMEMORY.md:1-2|note=[x]\n</citation_entries>\n<session_ids>\n</session_ids>\n</memory-citation>`
    const r = parseCitations(text)
    expect(r.length).toBe(1)
    expect(r[0].sessionIds).toEqual([])
    expect(r[0].entries.length).toBe(1)
  })

  it("strips the rich block from the reply", () => {
    expect(stripCitations(RICH)).toBe("The build command is bun run build.")
  })
})

describe("parseCitations", () => {
  it("parses a single citation block", () => {
    const r = parseCitations(SAMPLE)
    expect(r.length).toBe(1)
    expect(r[0].sessionIds).toEqual(["session-1", "session-2"])
  })

  it("parses multiple citation blocks", () => {
    const r = parseCitations(MULTI)
    expect(r.length).toBe(2)
    expect(r[0].sessionIds).toEqual(["abc-1"])
    expect(r[1].sessionIds).toEqual(["def-2", "def-3"])
  })

  it("returns empty when no citations", () => {
    expect(parseCitations(NONE)).toEqual([])
  })

  it("ignores empty citation_entries", () => {
    expect(parseCitations(`<memory-citation><citation_entries></citation_entries></memory-citation>`)).toEqual([])
  })
})

describe("extractCitedSessionIds", () => {
  it("dedupes session ids across blocks", () => {
    const text =
      `<memory-citation><citation_entries>a,b</citation_entries></memory-citation>` +
      `<memory-citation><citation_entries>b,c</citation_entries></memory-citation>`
    expect(extractCitedSessionIds(text).sort()).toEqual(["a", "b", "c"])
  })
})

describe("stripCitations", () => {
  it("removes citation blocks and preserves prose", () => {
    expect(stripCitations(SAMPLE)).toBe("Here is an answer from memory.")
  })

  it("removes multiple citation blocks", () => {
    const out = stripCitations(MULTI)
    expect(out).toContain("First answer.")
    expect(out).toContain("Second answer.")
    expect(out).not.toContain("memory-citation")
  })

  it("leaves non-citation text unchanged", () => {
    expect(stripCitations(NONE)).toBe(NONE)
    expect(stripCitations("plain text")).toBe("plain text")
  })

  it("handles extra whitespace in a citation block", () => {
    const text = `answer\n\n<memory-citation>\n  <citation_entries>  s1 , s2  </citation_entries>\n</memory-citation>\n\n`
    expect(extractCitedSessionIds(text).sort()).toEqual(["s1", "s2"])
    expect(stripCitations(text)).toBe("answer")
  })
})
