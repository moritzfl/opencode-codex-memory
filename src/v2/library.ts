import fs from "node:fs"
import path from "node:path"
import { Marked, type Token, type Tokens } from "marked"
import { setImmediate as yieldToHost } from "node:timers/promises"
import { saveMemoryNote } from "../../tools/memory.js"
import { safeResolveUnderRoot, withRegularFileNoFollow } from "../path-guard.js"
import { memoryRoot } from "../paths.js"
import { isPluginShuttingDown } from "../lifecycle.js"
import { peekSessionMemoryVersion, withSessionMemoryVersion } from "../session-version.js"
import { hydrateSessionState } from "../session-state.js"
import {
  collectionLabels,
  itemLabels,
  type Collection,
  type ItemKind,
  type LibraryItem,
  type LibraryListing,
} from "./library-rpc.js"

const folders = { note: "extensions/ad_hoc/notes", skill: "skills", recap: "rollout_summaries" } as const
const PAGE_BYTES = 16 * 1024
const LIST_SIZE = 12

interface LibraryScope {
  sessionID?: string
  expectedVersion?: string
}

function libraryVersion(input: LibraryScope) {
  const version = peekSessionMemoryVersion(input.sessionID)
  if (input.expectedVersion && version !== input.expectedVersion)
    throw new Error("The selected memory version changed. Refresh the panel.")
  return version
}

function itemKind(rel: string): ItemKind | undefined {
  if (rel === "memory_summary.md") return "summary"
  if (rel === "MEMORY.md") return "handbook"
  const parts = rel.split("/")
  if (parts.some((part) => !part || part.startsWith(".") || /[\\:\0]/.test(part))) return
  if (parts.length === 3 && parts[0] === folders.skill && parts[2] === "SKILL.md") return "skill"
  if (!rel.endsWith(".md")) return
  if (parts.slice(0, -1).join("/") === folders.note) return "note"
  if (parts.length === 2 && parts[0] === folders.recap) return "recap"
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT"
}

function datedName(rel: string): string | undefined {
  return path.posix
    .basename(rel)
    .match(/^(\d{4}-\d\d-\d\dT\d\d)-(\d\d)-(\d\d)/)
    ?.slice(1)
    .join(":")
}

/** Match adjacent pages at a UTF-8 character boundary, including long, single-line handbooks. */
function readPage(fd: number, size: number, page: number): string {
  const start = page * PAGE_BYTES
  const bytes = Buffer.alloc(Math.min(PAGE_BYTES + 3, size - start))
  const count = fs.readSync(fd, bytes, 0, bytes.length, start)
  const boundary = (n: number) => {
    while (n < count && (bytes[n]! & 0xc0) === 0x80) n++
    return n
  }
  return bytes.toString("utf8", boundary(0), boundary(Math.min(PAGE_BYTES, count)))
}

function displayBody(kind: ItemKind, text: string): string {
  if (kind === "note")
    return text.replace(/^# [^\n]*\r?\n\r?\n- created: [^\n]*\r?\n(?:- session: [^\n]*\r?\n)?\r?\n/, "")
  if (kind === "recap")
    return text.replace(
      /^session_id: [^\n]*\r?\nupdated_at: [^\n]*\r?\ncwd: [^\n]*\r?\n(?:git_branch: [^\n]*\r?\n)?usage_count: [^\n]*\r?\n\r?\n/,
      "",
    )
  if (kind === "skill") return text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "")
  if (kind === "summary") return text.replace(/^v1\r?\n/, "")
  return text
}

const markdown = new Marked()

function renderTokens(tokens: Token[], query: string, block = false): string {
  return tokens.map((token) => renderToken(token, query)).join(block ? "\n" : "")
}

function renderReferenceLabels(text: string): string {
  return text.replace(/!\[([^\]]*)\]\[[^\]]*\]/g, "$1").replace(/\[([^\]]+)\]\[[^\]]*\]/g, "$1")
}

function renderToken(token: Token, query: string): string {
  const item = token as Tokens.Generic
  switch (item.type) {
    case "code":
    case "codespan":
    case "escape":
      return item.text ?? ""
    case "link":
    case "image": {
      const label = item.tokens ? renderTokens(item.tokens, query) : item.text
      if (item.autolink) return label
      const destination = `${item.href ?? ""} ${item.title ?? ""}`.trim()
      if (query && destination.toLowerCase().includes(query) && !label.toLowerCase().includes(query)) {
        const title = item.title ? ` "${item.title}"` : ""
        return `${label} (${item.href}${title})`
      }
      return label
    }
    case "list":
      return item.items.map((entry: Token) => renderToken(entry, query)).join("\n")
    case "blockquote":
    case "list_item":
      return renderTokens(item.tokens ?? [], query, true)
    case "table":
      return [item.header, ...item.rows]
        .map((row: Tokens.TableCell[]) => row.map((cell) => renderTokens(cell.tokens, query)).join(" | "))
        .join("\n")
    case "space":
    case "br":
      return "\n"
    case "def": {
      const destination = `${item.href ?? ""} ${item.title ?? ""}`.trim()
      return query && destination.toLowerCase().includes(query) ? destination : ""
    }
    case "hr":
      return ""
    case "html":
      return item.text
    default:
      if (item.tokens) {
        const inline = ["paragraph", "heading", "strong", "em", "del", "text"].includes(item.type)
        return renderTokens(item.tokens, query, !inline)
      }
      return typeof item.text === "string" ? renderReferenceLabels(item.text) : ""
  }
}

function plainExcerpt(text: string, limit?: number, query = ""): string {
  const plain = renderTokens(markdown.lexer(text), query, true).replace(/\s+/g, " ").trim()
  return limit === undefined ? plain : plain.slice(0, limit)
}

function normalizeNewlines(text: string): { text: string; offsets: number[] } {
  const parts: string[] = []
  const offsets = [0]
  for (let index = 0; index < text.length; index++) {
    if (text[index] === "\r") {
      if (text[index + 1] === "\n") index++
      parts.push("\n")
    } else {
      parts.push(text[index]!)
    }
    offsets.push(index + 1)
  }
  return { text: parts.join(""), offsets }
}

function tokenAt(tokens: Token[], source: string, index: number): { token: Token; start: number } | undefined {
  let cursor = 0
  for (const token of tokens) {
    if (!token.raw) continue
    const start = source.indexOf(token.raw, cursor)
    if (start < 0) return
    const end = start + token.raw.length
    if (index >= start && index < end) return { token, start }
    cursor = end
  }
}

function describe(rel: string, kind: ItemKind, raw: string): LibraryItem {
  const body = displayBody(kind, raw).trim()
  const heading = (kind === "note" ? raw : body).match(/^#\s+(.+)$/m)?.[1]?.trim()
  const slug = (kind === "skill" ? rel.split("/")[1]! : path.posix.basename(rel, ".md"))
    .replace(/^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d[-_](?:[a-f0-9]{4}-)?/, "")
    .replace(/[-_]/g, " ")
  const title =
    kind === "summary" || kind === "handbook"
      ? itemLabels[kind]
      : heading === "Ad-hoc note"
        ? body.split("\n")[0]
        : heading || slug
  const description = kind === "skill" ? raw.match(/^description:[ \t]*["']?(.+?)["']?\r?$/m)?.[1] : undefined
  // Use the opening passage rather than flattening every heading into the library preview.
  const passage = body.replace(/^(?:#{1,6}[ \t]+[^\n]*\r?\n\s*)+/, "").split(/\r?\n\s*\r?\n/, 1)[0]!
  const excerpt = plainExcerpt(description && !/^[>|][-+]?$/.test(description) ? description : passage, 170)
  const source =
    kind === "note"
      ? raw.match(/^# [^\n]*\r?\n\r?\n- created: [^\n]*\r?\n- session: (ses_[\w-]+)\r?(?:\n|$)/)
      : kind === "recap"
        ? raw.match(/^session_id: (ses_[\w-]+)\r?(?:\n|$)/)
        : undefined
  const date = datedName(rel)?.slice(0, 10)
  return {
    path: rel,
    kind,
    title: title?.slice(0, 120) || itemLabels[kind],
    excerpt,
    ...(date && { date }),
    ...(source && { sessionID: source[1] }),
  }
}

function candidates(root: string, collection: Collection, version: string): string[] {
  const files: { rel: string; time: string; kind: string }[] = []
  for (const [kind, dir] of Object.entries(folders)) {
    if (collection !== "all" && collection !== kind) continue
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(safeResolveUnderRoot(root, dir), { withFileTypes: true })
    } catch (error) {
      if (missing(error)) continue
      throw error
    }
    for (const entry of entries) {
      if (kind === "skill" ? !entry.isDirectory() : !entry.isFile()) continue
      const rel = `${dir}/${entry.name}${kind === "skill" ? "/SKILL.md" : ""}`
      if (!itemKind(rel)) continue
      files.push({ rel, time: datedName(rel) ?? "", kind })
    }
  }
  files.sort((a, b) => b.time.localeCompare(a.time) || a.rel.localeCompare(b.rel))
  const references =
    collection !== "all" ? [] : version === "v1" ? ["memory_summary.md", "MEMORY.md"] : ["memory_summary.md"]
  // Give each collection a place on the first screen even when there are thousands of recaps.
  const paths = new Set(references)
  if (collection === "all") {
    for (const kind of Object.keys(folders)) {
      const first = files.find((file) => file.kind === kind)
      if (first) paths.add(first.rel)
    }
  }
  for (const file of files) paths.add(file.rel)
  return [...paths]
}

function chunk(root: string, rel: string, page: number) {
  const target = safeResolveUnderRoot(root, rel)
  return withRegularFileNoFollow(target, fs.constants.O_RDONLY, (fd, stat) => {
    const pages = Math.max(1, Math.ceil(stat.size / PAGE_BYTES))
    return { raw: page < pages ? readPage(fd, stat.size, page) : "", pages }
  })
}

function readDocument(root: string, rel: string, kind: ItemKind): { raw: string; text: string } {
  const target = safeResolveUnderRoot(root, rel)
  return withRegularFileNoFollow(target, fs.constants.O_RDONLY, (fd) => {
    const raw = fs.readFileSync(fd, "utf8")
    return { raw, text: displayBody(kind, raw) }
  })
}

async function searchItem(
  root: string,
  rel: string,
  kind: ItemKind,
  query: string,
  signal?: AbortSignal,
): Promise<LibraryItem | undefined> {
  const { raw: first } = chunk(root, rel, 0)
  if (!first.trim() || first.includes("\0")) return
  if (kind === "handbook" && first.trim() === "# MEMORY.md\n\n_Searchable index of memories._") return
  const item = describe(rel, kind, first)
  if (!query || `${item.title}\n${item.excerpt}\n${rel}`.toLowerCase().includes(query)) return item

  await yieldToHost()
  signal?.throwIfAborted()
  const document = readDocument(root, rel, kind)
  const normalized = normalizeNewlines(document.text)
  const index = normalized.text.toLowerCase().indexOf(query)
  if (index < 0) return

  const prefixLength = document.raw.length - document.text.length
  const rawIndex = prefixLength + normalized.offsets[index]!
  item.page = Math.floor(Buffer.byteLength(document.raw.slice(0, rawIndex), "utf8") / PAGE_BYTES)

  await yieldToHost()
  signal?.throwIfAborted()
  const selected = tokenAt(markdown.lexer(normalized.text), normalized.text, index)
  const rendered = selected ? renderToken(selected.token, query) : ""
  const plainIndex = rendered.toLowerCase().indexOf(query)
  const excerptIndex = plainIndex >= 0 ? plainIndex : index
  const excerptText = plainIndex >= 0 ? rendered : normalized.text
  item.excerpt = excerptText
    .slice(Math.max(0, excerptIndex - 45), excerptIndex + Math.max(query.length, 100))
    .replace(/\s+/g, " ")
    .trim()
  return item
}

export async function listMemory(
  input: LibraryScope & { collection?: Collection; query?: string; offset?: number },
  signal?: AbortSignal,
): Promise<LibraryListing> {
  if (input.sessionID) await hydrateSessionState(input.sessionID)
  const version = libraryVersion(input)
  const root = memoryRoot(version)
  const collection = input.collection ?? "all"
  const query = (input.query ?? "").trim().toLowerCase()
  const offset = input.offset ?? 0
  if (
    !Object.hasOwn(collectionLabels, collection) ||
    (input.query?.length ?? 0) > 200 ||
    !Number.isSafeInteger(offset) ||
    offset < 0
  )
    throw new Error("Invalid library filter.")
  const files = candidates(root, collection, version)
  const items: LibraryItem[] = []
  for (let i = offset; i < files.length; i++) {
    if ((i - offset) % 16 === 0) {
      await yieldToHost()
      signal?.throwIfAborted()
    }
    const rel = files[i]!
    const file = safeResolveUnderRoot(root, path.posix.dirname(rel))
    const target = path.join(file, path.posix.basename(rel))
    try {
      if (!fs.lstatSync(target).isFile()) continue
      const item = await searchItem(root, rel, itemKind(rel)!, query, signal)
      if (!item) continue
      if (items.length === LIST_SIZE) return { items, next: i }
      items.push(item)
    } catch (error) {
      if (!missing(error)) throw error
    }
  }
  return { items, next: null }
}

export function readMemoryItem(input: LibraryScope & { path: string; page?: number }) {
  const version = libraryVersion(input)
  const kind = itemKind(input.path)
  if (!kind || (kind === "handbook" && version !== "v1")) throw new Error("Not a memory library item.")
  const page = input.page ?? 0
  if (!Number.isSafeInteger(page) || page < 0) throw new Error("Invalid page.")
  let part: ReturnType<typeof chunk>
  try {
    part = chunk(memoryRoot(version), input.path, page)
  } catch (error) {
    if (missing(error)) throw new Error("This item is no longer in the library. Go back to see the current list.")
    throw error
  }
  if (page >= part.pages) throw new Error("This page is no longer available. Reopen the item.")
  return { text: page === 0 ? displayBody(kind, part.raw) : part.raw, pages: part.pages }
}

export function savePanelNote(input: LibraryScope & { note: string }): LibraryItem {
  if (isPluginShuttingDown()) throw new Error("The memory service is stopping.")
  const note = input.note.trim()
  if (!note || note.length > 4000) throw new Error("Enter a note of 1–4,000 characters.")
  const title = note.split(/\r?\n/, 1)[0]!.slice(0, 120)
  libraryVersion(input)
  return withSessionMemoryVersion(input.sessionID, () => {
    const rel = saveMemoryNote(note, title, input.sessionID).split(path.sep).join("/")
    return {
      path: rel,
      kind: "note",
      title,
      date: datedName(rel)!.slice(0, 10),
      excerpt: plainExcerpt(note, 170),
      ...(input.sessionID && { sessionID: input.sessionID }),
    }
  })
}
