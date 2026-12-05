import fs from "fs"
import path from "path"
import { setImmediate as yieldToHost } from "node:timers/promises"
import {
  safeResolveMemoryPath,
  safeResolveUnderRoot,
  assertMemoryRootSafe,
  readRegularFileNoFollow,
  writeRegularFileNoFollow,
} from "../src/path-guard.js"
import { tool as defineTool, schema, type ToolDefinition } from "../src/tool.js"
import { withSessionMemoryVersion } from "../src/session-version.js"

// The V2 adapter calls these definitions. Resolve once for the whole tool
// execution, so relative paths follow the namespace injected into this chat.
function sessionTool(definition: Parameters<typeof defineTool>[0]) {
  const base = defineTool(definition)
  return {
    ...base,
    execute: (args: any, ctx: any) => withSessionMemoryVersion(ctx.sessionID, () => base.execute(args, ctx)),
  }
}
const tool = Object.assign(sessionTool, { schema })

const MAX_READ_BYTES = 256 * 1024

// Keep public declarations on the SDK's type rather than a nested Zod import.
export const memory_read: ToolDefinition = tool({
  description:
    "Read a file from the persistent memory workspace (MEMORY.md, rollout_summaries/*, skills/*, etc.). " +
    "Paths are relative to the memory root and cannot escape it. Supports line_offset/max_lines for " +
    "reading a window of a large file; line_offset is 1-indexed and the starting line is reported.",
  args: {
    path: tool.schema
      .string()
      .describe("Relative path inside the memory workspace (e.g. MEMORY.md, rollout_summaries/session-xyz.md)."),
    line_offset: tool.schema.number().int().min(1).optional().describe("1-indexed line to start reading from."),
    max_lines: tool.schema.number().int().min(1).optional().describe("Maximum number of lines to return."),
  },
  async execute(args, ctx) {
    try {
      const fullPath = safeResolveMemoryPath(args.path)
      if (!fs.existsSync(fullPath)) {
        return { output: `Not found: ${args.path}` }
      }
      const stat = fs.lstatSync(fullPath)
      if (stat.isDirectory()) {
        const entries = visibleEntries(fullPath)
          .sort((a, b) => comparePathNames(a.name, b.name))
          .map((e) => e.name)
        return {
          output:
            `Directory ${args.path}/\n` +
            entries.map((e) => `- ${e}`).join("\n") +
            "\n(use memory_list for sorted, typed listings)",
          metadata: { kind: "directory", entries },
        }
      }
      // Read the whole file and apply the line window FIRST; the byte cap
      // applies to the WINDOWED output. Capping the raw read used to make
      // lines beyond the first 256 KiB unreachable regardless of line_offset.
      const text = readRegularFileNoFollow(fullPath).content.toString("utf8")
      // Line windowing mirrors codex memories/read: 1-indexed offset, bounded
      // line count, and the start line reported so file:line citations work.
      const startLine = args.line_offset ?? 1
      let lines = text.split(/\r?\n/)
      const totalLines = lines.length
      if (startLine > totalLines) {
        return { output: `memory_read error: line_offset ${startLine} exceeds file length (${totalLines} lines).` }
      }
      lines = lines.slice(startLine - 1)
      let lineTruncated = false
      if (args.max_lines !== undefined && lines.length > args.max_lines) {
        lines = lines.slice(0, args.max_lines)
        lineTruncated = true
      }
      let body = lines.join("\n")
      let byteTruncated = false
      if (Buffer.byteLength(body, "utf8") > MAX_READ_BYTES) {
        byteTruncated = true
        // Byte-accurate cut; drop a possibly split trailing multibyte char.
        body = Buffer.from(body, "utf8")
          .subarray(0, MAX_READ_BYTES)
          .toString("utf8")
          .replace(/\uFFFD+$/, "")
      }
      const notes: string[] = []
      if (lineTruncated) notes.push(`[stopped after ${args.max_lines} lines; file has ${totalLines}]`)
      if (byteTruncated) notes.push(`[output truncated at ${MAX_READ_BYTES} bytes; use line_offset to page]`)
      const header = startLine > 1 ? `[starting at line ${startLine}]\n` : ""
      return {
        output: header + body + (notes.length ? "\n\n" + notes.join("\n") : ""),
        metadata: {
          path: args.path,
          bytes: stat.size,
          start_line_number: startLine,
          truncated: byteTruncated || lineTruncated,
        },
      }
    } catch (err) {
      return { output: `memory_read error: ${(err as Error).message}` }
    }
  },
})

/** Skip hidden entries and symlinks, mirroring codex local/list.rs + local/search.rs walkers. */
function visibleEntries(dir: string): { name: string; isDir: boolean }[] {
  // Dirent file types (readdir withFileTypes) — codex read_sorted_dir_entries
  // uses entry.file_type() so listing never follows symlinks.
  let ents: fs.Dirent[]
  try {
    ents = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
  const out: { name: string; isDir: boolean }[] = []
  for (const ent of ents) {
    if (ent.name.startsWith(".")) continue
    if (ent.isSymbolicLink()) continue
    if (ent.isDirectory()) out.push({ name: ent.name, isDir: true })
    else if (ent.isFile()) out.push({ name: ent.name, isDir: false })
  }
  return out
}

const LIST_MAX_RESULTS = 2000

// Codex sorts paths lexically (`Path` ordering), not with locale collation.
// Keep ordering stable across hosts and match ASCII path ordering.
function comparePathNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

export const memory_list: ToolDefinition = tool({
  description:
    "List the immediate entries of a directory in the persistent memory workspace, sorted by name, " +
    "with entry types. Hidden files and symlinks are skipped. Supports cursor pagination and listing " +
    "a single file. Use path '' (empty) for the memory root.",
  args: {
    path: tool.schema
      .string()
      .default("")
      .describe("Relative directory path inside the memory workspace ('' for the root)."),
    cursor: tool.schema.string().optional().describe("Pagination cursor from a previous response's next_cursor."),
    max_results: tool.schema
      .number()
      .int()
      .min(1)
      .max(LIST_MAX_RESULTS)
      .default(LIST_MAX_RESULTS)
      .describe("Maximum entries to return."),
  },
  async execute(args) {
    try {
      const root = assertMemoryRootSafe()
      const fullPath = safeResolveMemoryPath(args.path || ".")
      if (!fs.existsSync(fullPath)) return { output: `Not found: ${args.path}` }
      // lstat: do not follow a TOCTOU symlink swap after safeResolve checked.
      // Symlinked dirs are rejected by design (same as path-guard / codex), not
      // a regression from the TOCTOU fix — report that explicitly.
      const st = fs.lstatSync(fullPath)
      if (st.isSymbolicLink()) {
        return { output: `memory_list error: symlinks are not allowed in the memory workspace: ${args.path}` }
      }
      const entries = st.isFile()
        ? [{ path: path.relative(root, fullPath).split(path.sep).join("/"), entry_type: "file" as const }]
        : st.isDirectory()
          ? visibleEntries(fullPath)
              .sort((a, b) => comparePathNames(a.name, b.name))
              .map((e) => ({
                path: path.relative(root, path.join(fullPath, e.name)).split(path.sep).join("/"),
                entry_type: e.isDir ? ("directory" as const) : ("file" as const),
              }))
          : []

      let startIndex = 0
      if (args.cursor !== undefined) {
        if (!/^\d+$/.test(args.cursor)) {
          return { output: `memory_list error: invalid cursor "${args.cursor}" (must be a non-negative integer).` }
        }
        startIndex = Number(args.cursor)
        if (!Number.isSafeInteger(startIndex)) {
          return { output: `memory_list error: invalid cursor "${args.cursor}" (must be a non-negative integer).` }
        }
      }
      if (startIndex > entries.length) {
        return { output: `memory_list error: cursor ${args.cursor} exceeds result count ${entries.length}.` }
      }

      const maxResults = args.max_results ?? LIST_MAX_RESULTS
      const endIndex = Math.min(startIndex + maxResults, entries.length)
      const nextCursor = endIndex < entries.length ? String(endIndex) : null
      const truncated = nextCursor !== null
      const listing = entries.slice(startIndex, endIndex)
      if (listing.length === 0) {
        const output = st.isDirectory()
          ? entries.length === 0
            ? `Directory ${args.path || "."} is empty.`
            : `No entries at cursor ${startIndex} for directory ${args.path || "."}.`
          : ""
        return {
          output,
          metadata: { path: args.path, entries: [], next_cursor: nextCursor, truncated },
        }
      }
      return {
        output:
          listing.map((e) => `${e.entry_type === "directory" ? "d" : "f"} ${e.path}`).join("\n") +
          (truncated ? `\n[truncated: ${entries.length - endIndex} more entries; pass cursor=${nextCursor}]` : ""),
        metadata: { path: args.path, entries: listing, next_cursor: nextCursor, truncated },
      }
    } catch (err) {
      return { output: `memory_list error: ${(err as Error).message}` }
    }
  },
})

// Time-anchored memory files carry their session/note timestamp as a filename
// prefix: 2026-07-03T05-11-22-<hash>-<slug>.md / 2026-07-03T05-11-22_<slug>.md
function fileTimestamp(name: string): number | null {
  const m = name.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})/)
  if (!m) return null
  const ts = Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`)
  return Number.isNaN(ts) ? null : ts
}

// Accepts YYYY-MM-DD (whole-day boundary) or a full ISO datetime.
function parseDateArg(value: string, endOfDay: boolean): number | null {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const ts = Date.parse(`${value}T00:00:00Z`)
    if (Number.isNaN(ts)) return null
    return endOfDay ? ts + 24 * 60 * 60 * 1000 - 1 : ts
  }
  const ts = Date.parse(value)
  return Number.isNaN(ts) ? null : ts
}

interface CandidateFile {
  rel: string
  abs: string
  ts: number | null
}

// Walks every non-hidden, non-symlink file (codex searches all files, not an
// extension allowlist), in sorted order for deterministic results.
function collectSearchFiles(start: string, prefix: string): CandidateFile[] {
  const files: CandidateFile[] = []
  const walk = (dir: string, rel: string) => {
    const entries = visibleEntries(dir).sort((a, b) => comparePathNames(a.name, b.name))
    for (const { name, isDir } of entries) {
      const abs = path.join(dir, name)
      const relPath = rel ? `${rel}/${name}` : name
      if (isDir) {
        walk(abs, relPath)
      } else {
        files.push({ rel: relPath, abs, ts: fileTimestamp(name) })
      }
    }
  }
  walk(start, prefix)
  return files
}

function firstContentLine(content: string): string {
  for (const line of content.split(/\r?\n/)) {
    const t = line.trim()
    if (!t) continue
    // Skip the metadata header lines of summary/note files.
    if (/^(session_id|updated_at|cwd|usage_count|created|session):/i.test(t)) continue
    return t.slice(0, 160)
  }
  return "(empty)"
}

// --- search engine, ported from codex ext/memories/src/local/search.rs ---

const SEARCH_MAX_RESULTS = 200 // codex MAX_SEARCH_RESULTS (= default)
const SEARCH_PAGE_BYTES = 128 * 1024
const SNIPPET_BYTES = 16 * 1024

interface SearchMatch {
  path: string
  match_line_number: number
  content_start_line_number: number
  content: string
  matched_queries: string[]
}

// codex SearchComparison::prepare: lowercase when case-insensitive; when
// normalized, keep ONLY alphanumeric characters (Unicode) so "blue-green",
// "blue green" and "bluegreen" compare equal.
function prepareComparable(value: string, caseSensitive: boolean, normalized: boolean): string {
  let v = caseSensitive ? value : value.toLowerCase()
  if (normalized) v = v.replace(/[^\p{L}\p{N}]/gu, "")
  return v
}

type MatchMode = "any" | "all_on_same_line" | "all_within_lines"

/** A minimal covering window ends exactly when the oldest last-seen query moves forward. */
async function searchFileContent(
  lines: string[],
  preparedQueries: string[],
  mode: MatchMode,
  lineCount: number,
  caseSensitive: boolean,
  normalized: boolean,
  signal: AbortSignal,
  hit: (start: number, end: number, flags?: boolean[]) => void,
): Promise<void> {
  const last = preparedQueries.map(() => -1)
  let previous = -1
  for (let i = 0; i < lines.length; i++) {
    if (i && i % 2048 === 0) {
      await yieldToHost()
      signal?.throwIfAborted()
    }
    const line = prepareComparable(lines[i], caseSensitive, normalized)
    const flags = preparedQueries.map((q) => line.includes(q))
    if (mode !== "all_within_lines") {
      if (mode === "any" ? flags.some(Boolean) : flags.every(Boolean)) hit(i, i, flags)
      continue
    }
    for (let q = 0; q < flags.length; q++) if (flags[q]) last[q] = i
    const start = Math.min(...last)
    if (start > previous && i - start < lineCount) hit(start, i)
    previous = start
  }
}

/** Materialize only returned matches. Keep the hit visible even with huge leading context. */
function searchSnippet(lines: string[], start: number, end: number, context: number) {
  let first = start
  let bytes = 0
  while (first > Math.max(0, start - context)) {
    const extra = Buffer.byteLength(lines[first - 1]) + 1
    if (bytes + extra > SNIPPET_BYTES / 4) break
    bytes += extra
    first--
  }
  const chunks = lines.slice(first, start)
  for (let i = start; i <= Math.min(end + context, lines.length - 1); i++) {
    const line = lines[i]
    const room = SNIPPET_BYTES - bytes - 32
    if (line.length > room || Buffer.byteLength(line) > room) {
      chunks.push(
        Buffer.from(line.slice(0, Math.max(0, room)))
          .subarray(0, Math.max(0, room))
          .toString("utf8")
          .replace(/\uFFFD$/, "") + " […truncated]",
      )
      break
    }
    chunks.push(line)
    bytes += Buffer.byteLength(line) + 1
  }
  return { content_start_line_number: first + 1, content: chunks.join("\n") }
}

function renderMatch(m: SearchMatch): string {
  const header = `${m.path}:${m.match_line_number}`
  if (!m.content.includes("\n") && m.content_start_line_number === m.match_line_number) {
    return `${header}: ${m.content}`
  }
  return `${header} (content from line ${m.content_start_line_number}):\n${m.content}`
}

export const memory_search: ToolDefinition = tool({
  description:
    "Search the persistent memory workspace (MEMORY.md, rollout_summaries/*, skills/*) for substring " +
    "matches. Supports multiple queries with match_mode: 'any' (a line matching any query), " +
    "'all_on_same_line' (a line containing every query), or 'all_within_lines' (all queries within a " +
    "window of line_count lines). Optional path scoping, context lines, and cursor pagination. " +
    "Optional since/until restrict the search to time-anchored files (rollout summaries, ad-hoc " +
    "notes) from that period — useful to recall what the user was working on around a given time. " +
    "With since/until and no queries, returns a chronological listing of that period's sessions/notes.",
  args: {
    queries: tool.schema
      .array(tool.schema.string())
      .optional()
      .describe("Search substrings (at least one, non-empty after trim). Optional only when since/until is set."),
    match_mode: tool.schema
      .enum(["any", "all_on_same_line", "all_within_lines"])
      .default("any")
      .describe("How multiple queries combine (default any)."),
    line_count: tool.schema
      .number()
      .int()
      .min(1)
      .optional()
      .describe("Window size in lines for all_within_lines (required for that mode)."),
    path: tool.schema
      .string()
      .optional()
      .describe("Restrict the search to a file or directory relative to the memory root."),
    cursor: tool.schema.string().optional().describe("Pagination cursor from a previous response's next_cursor."),
    context_lines: tool.schema.number().int().min(0).default(0).describe("Extra lines of context around each match."),
    case_sensitive: tool.schema
      .boolean()
      .default(true)
      .describe("Case-sensitive matching (default true, like codex memories/search)."),
    normalized: tool.schema
      .boolean()
      .default(false)
      .describe(
        "Compare only alphanumeric characters, ignoring separators (blue-green == bluegreen); combine with case_sensitive=false to also ignore case.",
      ),
    since: tool.schema
      .string()
      .optional()
      .describe("Only time-anchored files at/after this time (YYYY-MM-DD or ISO datetime)."),
    until: tool.schema
      .string()
      .optional()
      .describe("Only time-anchored files at/before this time (YYYY-MM-DD or ISO datetime; whole day for date-only)."),
    max_results: tool.schema
      .number()
      .int()
      .min(1)
      .max(SEARCH_MAX_RESULTS)
      .default(SEARCH_MAX_RESULTS)
      .describe("Max matches per page (default/max 200, like codex)."),
  },
  async execute(args, ctx) {
    try {
      // Walks from the root directly (no per-path resolution), so the root
      // symlink check must run here explicitly.
      const root = assertMemoryRootSafe()
      if (!fs.existsSync(root)) return { output: "Memory workspace is empty." }

      const queries = (args.queries ?? ([] as string[])).map((q: string) => q.trim())
      if (queries.length > 64 || queries.reduce((sum: number, q: string) => sum + Buffer.byteLength(q), 0) > 8192)
        return { output: "memory_search error: at most 64 queries and 8192 query bytes are supported." }
      if (args.queries && (queries.length === 0 || queries.some((q: string) => q.length === 0))) {
        return { output: "memory_search error: queries must be non-empty strings." }
      }
      if (queries.length === 0 && !args.since && !args.until) {
        return { output: "memory_search error: provide queries and/or since/until." }
      }
      const mode = (args.match_mode ?? "any") as MatchMode
      if (mode === "all_within_lines" && !(typeof args.line_count === "number" && args.line_count >= 1)) {
        return { output: "memory_search error: all_within_lines requires line_count >= 1." }
      }
      const since = args.since ? parseDateArg(args.since, false) : null
      if (args.since && since === null) return { output: `memory_search error: could not parse since="${args.since}".` }
      const until = args.until ? parseDateArg(args.until, true) : null
      if (args.until && until === null) return { output: `memory_search error: could not parse until="${args.until}".` }

      // Path scoping: a file searches just that file, a directory is walked.
      let files: CandidateFile[]
      if (args.path) {
        const start = safeResolveMemoryPath(args.path)
        let st: fs.Stats
        try {
          st = fs.lstatSync(start)
        } catch {
          return { output: `Not found: ${args.path}` }
        }
        const rel = args.path.replace(/\/+$/, "")
        files = st.isFile()
          ? [{ rel, abs: start, ts: fileTimestamp(path.basename(start)) }]
          : collectSearchFiles(start, rel)
      } else {
        files = collectSearchFiles(root, "")
      }

      const timeFiltered = since !== null || until !== null
      if (timeFiltered) {
        // Time filters only apply to time-anchored files; MEMORY.md etc. carry
        // no single timestamp and are excluded from time-scoped recall.
        files = files.filter(
          (f) => f.ts !== null && (since === null || f.ts >= since) && (until === null || f.ts <= until),
        )
        files.sort((a, b) => (b.ts ?? 0) - (a.ts ?? 0))
      }
      const rangeLabel = timeFiltered ? ` in ${args.since ?? "..."}..${args.until ?? "..."}` : ""

      if (queries.length === 0) {
        let startIndex = 0
        if (args.cursor !== undefined) {
          startIndex = Number.parseInt(args.cursor, 10)
          if (!Number.isInteger(startIndex) || startIndex < 0 || String(startIndex) !== args.cursor.trim()) {
            return { output: `memory_search error: invalid cursor "${args.cursor}" (must be a non-negative integer).` }
          }
          if (startIndex > files.length) {
            return { output: `memory_search error: cursor ${startIndex} exceeds result count ${files.length}.` }
          }
        }
        const endIndex = Math.min(startIndex + (args.max_results ?? SEARCH_MAX_RESULTS), files.length)
        const page = files.slice(startIndex, endIndex)
        const nextCursor = endIndex < files.length ? String(endIndex) : null
        const truncated = nextCursor !== null
        const listing = page.map((f) => {
          let content = ""
          try {
            content = readRegularFileNoFollow(f.abs).content.toString("utf8")
          } catch {}
          return `${new Date(f.ts!).toISOString()} ${f.rel} — ${firstContentLine(content)}`
        })
        if (files.length === 0) return { output: `No time-anchored memory files${rangeLabel}.` }
        if (listing.length === 0) {
          return {
            output: `No memory files at cursor ${startIndex}${rangeLabel}.`,
            metadata: { count: 0, next_cursor: nextCursor, truncated, since: args.since, until: args.until },
          }
        }
        return {
          output:
            `${listing.length} of ${files.length} memory file(s)${rangeLabel}` +
            `${truncated ? ` (more available; pass cursor=${nextCursor})` : ""}:\n` +
            listing.join("\n"),
          metadata: {
            count: listing.length,
            next_cursor: nextCursor,
            truncated,
            since: args.since,
            until: args.until,
          },
        }
      }

      const caseSensitive = args.case_sensitive ?? true
      const normalized = args.normalized ?? false
      const preparedQueries = queries.map((q: string) => prepareComparable(q, caseSensitive, normalized))
      if (preparedQueries.some((q: string) => q.length === 0)) {
        return { output: "memory_search error: a query is empty after normalization." }
      }

      const startIndex = args.cursor === undefined ? 0 : Number(args.cursor)
      if (
        !Number.isSafeInteger(startIndex) ||
        startIndex < 0 ||
        (args.cursor !== undefined && String(startIndex) !== args.cursor.trim())
      )
        return { output: `memory_search error: invalid cursor "${args.cursor}" (must be a non-negative integer).` }
      const pageMatches: SearchMatch[] = []
      const pageSize = args.max_results ?? SEARCH_MAX_RESULTS
      let count = 0
      let pageBytes = 0
      let pageFull = false
      files.sort((a, b) => comparePathNames(a.rel, b.rel))
      for (const f of files) {
        await yieldToHost()
        ctx.abort?.throwIfAborted()
        let content: string
        try {
          content = readRegularFileNoFollow(safeResolveUnderRoot(root, f.rel)).content.toString("utf8")
        } catch {
          continue
        }
        if (content.includes("\u0000")) continue // binary, like codex's InvalidData skip
        const lines = content.split(/\r?\n/)
        await searchFileContent(
          lines,
          preparedQueries,
          mode,
          args.line_count ?? 1,
          caseSensitive,
          normalized,
          ctx.abort ?? new AbortController().signal,
          (start, end, flags) => {
            if (count++ < startIndex || pageFull || pageMatches.length >= pageSize) return
            const match = {
              path: f.rel,
              match_line_number: start + 1,
              ...searchSnippet(lines, start, end, args.context_lines ?? 0),
              matched_queries: flags ? queries.filter((_: string, i: number) => flags[i]) : queries,
            }
            // Account for both the display text and persisted match metadata.
            const size = Buffer.byteLength(JSON.stringify(match)) + Buffer.byteLength(renderMatch(match)) + 1
            if (pageMatches.length && pageBytes + size > SEARCH_PAGE_BYTES) {
              pageFull = true
              return
            }
            pageBytes += size
            pageMatches.push(match)
          },
        )
      }
      if (startIndex > count)
        return { output: `memory_search error: cursor ${startIndex} exceeds result count ${count}.` }
      const endIndex = startIndex + pageMatches.length
      const nextCursor = endIndex < count ? String(endIndex) : null
      const truncated = nextCursor !== null

      const label = queries.map((q: string) => `"${q}"`).join(", ")
      if (count === 0) return { output: `No matches for ${label}${rangeLabel}.` }
      return {
        output:
          `${pageMatches.length} of ${count} match(es) for ${label}${rangeLabel}` +
          `${truncated ? ` (more available; pass cursor=${nextCursor})` : ""}:\n` +
          pageMatches.map(renderMatch).join("\n"),
        metadata: {
          queries,
          match_mode: mode === "all_within_lines" ? { type: mode, line_count: args.line_count } : { type: mode },
          path: args.path,
          matches: pageMatches,
          next_cursor: nextCursor,
          truncated,
          since: args.since,
          until: args.until,
        },
      }
    } catch (err) {
      return { output: `memory_search error: ${(err as Error).message}` }
    }
  },
})

const NOTES_DIR = "extensions/ad_hoc/notes"

/** Append in the caller's selected workspace. A note saved from Home has no originating session. */
export function saveMemoryNote(note: string, title?: string, sessionID?: string): string {
  const root = assertMemoryRootSafe()
  fs.mkdirSync(safeResolveMemoryPath(NOTES_DIR), { recursive: true })
  const ts = new Date().toISOString()
  const slug = (title ?? `note-${ts}`)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
  const stem = `${ts.slice(0, 19).replace(/[:.]/g, "-")}-${slug}`
  const header = `# ${title ?? "Ad-hoc note"}\n\n- created: ${ts}\n${sessionID ? `- session: ${sessionID}\n` : ""}\n`
  // Never overwrite another note, even when two windows save the same title in the same second.
  for (let i = 1; ; i++) {
    const file = safeResolveMemoryPath(path.join(NOTES_DIR, `${stem}${i === 1 ? "" : `-${i}`}.md`))
    try {
      writeRegularFileNoFollow(file, header + note + "\n", { exclusive: true })
      return path.relative(root, file)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST" || i >= 20) throw err
    }
  }
}

export const memory_add_note: ToolDefinition = tool({
  description:
    "Append a short ad-hoc note to the persistent memory workspace under extensions/ad_hoc/notes/. " +
    "Used when the user asks to remember something for future sessions.",
  args: {
    note: tool.schema.string().min(1).max(4000).describe("The note text to persist."),
    title: tool.schema.string().max(120).optional().describe("Optional short title for the note."),
  },
  async execute(args, ctx) {
    try {
      const file = saveMemoryNote(args.note, args.title, ctx.sessionID)
      return {
        output: `Note saved to ${file}`,
        metadata: { file, sessionID: ctx.sessionID },
      }
    } catch (err) {
      return { output: `memory_add_note error: ${(err as Error).message}` }
    }
  },
})
