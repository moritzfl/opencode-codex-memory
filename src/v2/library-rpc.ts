/** Curated, human-facing memory artifacts. No filesystem or SDK imports in the panel contract. */
export const collectionLabels = { all: "All", note: "Notes", skill: "Skills", recap: "Recaps" } as const
export type Collection = keyof typeof collectionLabels
export type ItemKind = Exclude<Collection, "all"> | "summary" | "handbook"
export const itemLabels: Record<ItemKind, string> = {
  note: "Saved note",
  skill: "Learned skill",
  recap: "Session recap",
  summary: "Memory summary",
  handbook: "Handbook",
}

export interface LibraryItem {
  path: string
  kind: ItemKind
  title: string
  excerpt: string
  date?: string
  sessionID?: string
  /** Page containing the search match. */
  page?: number
}

export interface LibraryListing {
  items: LibraryItem[]
  next: number | null
}

export interface LibraryPage {
  text: string
  pages: number
}

const sessionID = { type: "string" } as const
const scope = { sessionID, expectedVersion: { type: "string", enum: ["v1", "v2"] } } as const
const offset = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER } as const
const item = {
  type: "object",
  properties: {
    path: { type: "string" },
    kind: { type: "string", enum: Object.keys(itemLabels) },
    title: { type: "string" },
    excerpt: { type: "string" },
    date: { type: "string" },
    sessionID,
    page: offset,
  },
  required: ["path", "kind", "title", "excerpt"],
  additionalProperties: false,
} as const

export const libraryMethods = {
  listMemory: {
    input: {
      type: "object",
      properties: {
        ...scope,
        collection: { type: "string", enum: Object.keys(collectionLabels) },
        query: { type: "string", maxLength: 200 },
        offset,
      },
      additionalProperties: false,
    },
    output: {
      type: "object",
      properties: { items: { type: "array", items: item }, next: { type: ["integer", "null"], minimum: 0 } },
      required: ["items", "next"],
      additionalProperties: false,
    },
  },
  readMemoryItem: {
    input: {
      type: "object",
      properties: { ...scope, path: { type: "string" }, page: offset },
      required: ["path"],
      additionalProperties: false,
    },
    output: {
      type: "object",
      properties: { text: { type: "string" }, pages: { type: "integer", minimum: 1 } },
      required: ["text", "pages"],
      additionalProperties: false,
    },
  },
  saveNote: {
    input: {
      type: "object",
      properties: { ...scope, note: { type: "string", minLength: 1, maxLength: 4000 } },
      required: ["note"],
      additionalProperties: false,
    },
    output: item,
  },
} as const
