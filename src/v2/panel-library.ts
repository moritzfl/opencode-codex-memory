import { batch, createEffect, createMemo, createSignal, on, onCleanup } from "solid-js"
import {
  collectionLabels,
  itemLabels,
  type Collection,
  type ItemKind,
  type LibraryItem,
  type LibraryListing,
  type LibraryPage,
  type libraryMethods,
} from "./library-rpc.js"
import type { MemoryStatus } from "./status-rpc.js"

export const panelTabs = ["Library", "Activity", "Settings"] as const
export type PanelTabName = (typeof panelTabs)[number]
export const inspectorTabs = ["Activity", "Settings"] as const
const v1Collections = Object.keys(collectionLabels) as Collection[]
const v2Collections: Collection[] = ["all", "note", "recap"]
export const summaryGuidance = "Learned guidance lives in the memory summary."

export function libraryItemLabel(kind: ItemKind, version?: string): string {
  return kind === "skill" && version === "v2" ? "Saved skill file" : itemLabels[kind]
}

export function readerBody(item: LibraryItem, text: string, page: number): string {
  if (page !== 0) return text
  const body = text.trimStart()
  const first = body.split(/\r?\n/, 1)[0]!
  return first === item.title || first === `# ${item.title}` ? body.slice(first.length).trimStart() : text
}

const emptyLibrary: Record<Collection, string> = {
  all: "Nothing saved yet. Add your first note, or keep using OpenCode to build memory from past conversations.",
  note: "No saved notes yet. Add something you want OpenCode to remember.",
  skill: "No learned skills here yet. Memory V1 writes reusable procedures when it finds a repeatable workflow.",
  recap: "No published recaps yet. They appear as eligible conversations are processed and published.",
}
export function emptyLibraryText(collection: Collection, version: string): string {
  if (collection === "all" && version === "v2")
    return "No saved memory yet. Add a note now. The summary and recaps appear as conversations are processed."
  return emptyLibrary[collection]
}

type LibraryRequest = (
  method: keyof typeof libraryMethods,
  input: Record<string, unknown>,
  signal: AbortSignal,
) => Promise<unknown>

/** Only re-read on navigation, explicit refresh, or a change to the selected workspace. */
export function createPanelLibrary(
  request: LibraryRequest,
  visible: () => boolean,
  status: () => MemoryStatus | null,
  sessionID?: string,
) {
  const [collection, setCollection] = createSignal<Collection>("all")
  const [query, setQuery] = createSignal("")
  const [listing, setListing] = createSignal<LibraryListing>({ items: [], next: null })
  const [offsets, setOffsets] = createSignal([0])
  const [selected, setSelected] = createSignal<LibraryItem>()
  const [page, setPage] = createSignal(0)
  const [document, setDocument] = createSignal<LibraryPage>()
  const version = createMemo(() => status()?.sessionVersion)
  const collections = () => (version() === "v2" ? v2Collections : v1Collections)
  const readerLabel = createMemo(() => {
    const item = selected()
    if (!item) return ""
    const label = libraryItemLabel(item.kind, version())
    return label === item.title ? "" : label
  })
  const readerText = createMemo(() => {
    const item = selected()
    const doc = document()
    return item && doc ? readerBody(item, doc.text, page()) : ""
  })
  const [writing, setWriting] = createSignal(false)
  const [draft, setDraft] = createSignal("")
  const [busy, setBusy] = createSignal(false)
  const [saving, setSaving] = createSignal(false)
  const [error, setError] = createSignal("")
  const [notice, setNotice] = createSignal("")
  const scope = () => ({ ...(sessionID && { sessionID }), expectedVersion: status()?.sessionVersion })
  const contentKey = createMemo(() => {
    const snapshot = status()
    return visible() && snapshot?.libraryRevision !== undefined
      ? `${snapshot.libraryRevision}:${snapshot.lastSuccessAt}`
      : undefined
  })
  const lifetime = new AbortController()
  let reading: AbortController | undefined
  onCleanup(() => {
    lifetime.abort()
    reading?.abort()
  })

  async function refresh() {
    reading?.abort()
    if (!contentKey() || writing()) {
      setBusy(false)
      return
    }
    const controller = new AbortController()
    reading = controller
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)])
    const item = selected()
    setBusy(true)
    setError("")
    try {
      if (item) {
        const reply = (await request(
          "readMemoryItem",
          { ...scope(), path: item.path, page: page() },
          signal,
        )) as LibraryPage
        if (!controller.signal.aborted) setDocument(reply)
      } else {
        const reply = (await request(
          "listMemory",
          { ...scope(), collection: collection(), query: query(), offset: offsets().at(-1) },
          signal,
        )) as LibraryListing
        if (!controller.signal.aborted) setListing(reply)
      }
    } catch (cause) {
      if (!controller.signal.aborted) {
        if (item) setDocument(undefined)
        setError(
          `Couldn’t load ${item ? "this item" : "the library"}. ${cause instanceof Error ? cause.message : String(cause)}`,
        )
      }
    } finally {
      if (!controller.signal.aborted) setBusy(false)
    }
  }
  // Home follows the configured default; unstamped conversations can change stores too.
  // Discard the old file, filter and draft before showing the other store.
  createEffect(
    on([version, contentKey], ([current], previous) => {
      if (previous?.[0] && current !== previous[0]) {
        setDraft("")
        filter("all", "")
      } else {
        void refresh()
      }
    }),
  )

  function filter(kind: Collection, text: string) {
    batch(() => {
      setSelected(undefined)
      setDocument(undefined)
      setWriting(false)
      setCollection(kind)
      setQuery(text.trim().slice(0, 200))
      setOffsets([0])
      setListing({ items: [], next: null })
      setNotice("")
      setError("")
    })
    void refresh()
  }
  function listPage(next: boolean) {
    const offset = listing().next
    if (busy() || (next ? offset === null : offsets().length <= 1)) return
    setOffsets((current) => (next ? [...current, offset!] : current.slice(0, -1)))
    return refresh()
  }
  function open(item: LibraryItem, at = item.page ?? 0) {
    setSelected(item)
    setPage(at)
    setDocument(undefined)
    setWriting(false)
    setNotice("")
    void refresh()
  }
  function back() {
    if (saving()) return
    setWriting(false)
    setSelected(undefined)
    setDocument(undefined)
    setNotice("")
    return refresh()
  }
  function newNote() {
    reading?.abort()
    setBusy(false)
    setError("")
    setNotice("")
    setWriting(true)
  }
  async function save() {
    const note = draft().trim()
    if (!contentKey() || saving()) return
    if (!note || note.length > 4000) {
      setError("Enter a note of 1–4,000 characters.")
      return
    }
    setSaving(true)
    setError("")
    const destination = scope()
    try {
      const item = (await request(
        "saveNote",
        { ...destination, note },
        AbortSignal.any([lifetime.signal, AbortSignal.timeout(10_000)]),
      )) as LibraryItem
      if (lifetime.signal.aborted || destination.expectedVersion !== version()) return
      setDraft("")
      setQuery("")
      setCollection("note")
      setOffsets([0])
      setListing({ items: [], next: null })
      open(item)
      setNotice("Note saved. A later consolidation can use it.")
    } catch (cause) {
      if (!lifetime.signal.aborted && destination.expectedVersion === version())
        setError(
          `Save not confirmed. Check Notes before trying again. ${cause instanceof Error ? cause.message : String(cause)}`,
        )
    } finally {
      if (!lifetime.signal.aborted) setSaving(false)
    }
  }
  return {
    collection,
    collections,
    query,
    listing,
    offsets,
    selected,
    page,
    document,
    readerLabel,
    readerText,
    writing,
    draft,
    setDraft,
    busy,
    saving,
    error,
    notice,
    filter,
    listPage,
    open,
    back,
    newNote,
    save,
    refresh,
  }
}

export type PanelLibrary = ReturnType<typeof createPanelLibrary>
