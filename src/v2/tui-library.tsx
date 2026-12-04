import { createEffect, createSignal, For, onCleanup } from "solid-js"
import type { MouseEvent, ScrollBoxRenderable, TextareaRenderable } from "@opentui/core"
import { collectionLabels, type Collection } from "./library-rpc.js"
import { emptyLibraryText, libraryItemLabel, summaryGuidance, type PanelLibrary } from "./panel-library.js"
import type { TuiContext, TuiColors } from "./tui.js"

export function LibraryPane(props: {
  context: TuiContext
  color: TuiColors
  library: PanelLibrary
  version: string
  offline: boolean
  editing: (value: boolean) => void
  click: (action: () => void) => (event: MouseEvent) => void
}) {
  const { context, library, color, click } = props
  const [cursor, setCursor] = createSignal(0)
  const [searching, setSearching] = createSignal(false)
  let scroll: ScrollBoxRenderable | undefined
  let editor: TextareaRenderable | undefined
  const typing = () => library.writing() || searching()
  createEffect(() => props.editing(typing()))
  onCleanup(() => props.editing(false))
  const entries = () => library.listing().items
  function select(index: number) {
    const bounded = Math.max(0, Math.min(index, entries().length - 1))
    setCursor(bounded)
    scroll?.scrollChildIntoView(`memory-item-${bounded}`)
  }
  const open = (index: number) => {
    const item = entries()[index]
    if (!props.offline && item) {
      setCursor(index)
      library.open(item)
      scroll?.scrollTo(0)
    }
  }
  const back = () => {
    setSearching(false)
    library.back()
    queueMicrotask(() => select(cursor()))
  }
  const filter = (kind: Collection, query: string) => {
    setSearching(false)
    setCursor(0)
    scroll?.scrollTo(0)
    library.filter(kind, query)
  }
  const flip = (delta: number) => {
    if (props.offline || library.busy()) return
    const item = library.selected()
    if (item) {
      const next = library.page() + delta
      if (next < 0 || next >= (library.document()?.pages ?? 0)) return
      library.open(item, next)
    } else {
      library.listPage(delta > 0)
      setCursor(0)
    }
    scroll?.scrollTo(0)
  }
  const source = () => {
    const sessionID = library.selected()?.sessionID
    if (sessionID) {
      context.ui.dialog.clear()
      context.ui.router.navigate({ type: "session", sessionID })
    }
  }
  const move = (delta: number) => (library.selected() ? scroll?.scrollBy(delta) : select(cursor() + delta))
  const edge = (last: boolean) =>
    library.selected() ? scroll?.scrollTo(last ? scroll.scrollHeight : 0) : select(last ? entries().length - 1 : 0)
  const browse = () => !typing() && !library.selected() && !props.offline
  const find = () => {
    if (browse()) setSearching(true)
  }
  context.keymap.layer(() => ({
    mode: "modal",
    commands: [
      {
        title: "Search memory",
        bind: "/",
        enabled: browse,
        run: (_, event) => {
          event?.preventDefault()
          find()
        },
      },
      {
        title: "New memory note",
        bind: "n",
        enabled: browse,
        run: (_, event) => {
          event?.preventDefault()
          library.newNote()
        },
      },
      ...library.collections().map((kind, i) => ({
        title: collectionLabels[kind],
        bind: String(i + 1),
        enabled: browse,
        run: () => filter(kind, library.query()),
      })),
      { title: "Open memory item", bind: "return", enabled: browse, run: () => open(cursor()) },
      { title: "Back to library", bind: "backspace", enabled: () => !typing() && !!library.selected(), run: back },
      { title: "Cancel input", bind: "ctrl+g", enabled: typing, run: back },
      { title: "Save note", bind: "ctrl+s", enabled: library.writing, run: () => void library.save() },
      {
        title: "Open source conversation",
        bind: "s",
        enabled: () => !typing() && !!library.selected()?.sessionID,
        run: source,
      },
      { title: "Move up", bind: "up", enabled: () => !typing(), run: () => move(-1) },
      { title: "Move down", bind: "down", enabled: () => !typing(), run: () => move(1) },
      {
        title: "Scroll up",
        bind: "pageup",
        enabled: () => !typing(),
        run: () => {
          scroll?.scrollBy(-1, "viewport")
        },
      },
      {
        title: "Scroll down",
        bind: "pagedown",
        enabled: () => !typing(),
        run: () => {
          scroll?.scrollBy(1, "viewport")
        },
      },
      { title: "Previous page", bind: "[", enabled: () => !typing(), run: () => flip(-1) },
      { title: "Next page", bind: "]", enabled: () => !typing(), run: () => flip(1) },
      { title: "First item", bind: "home", enabled: () => !typing(), run: () => edge(false) },
      { title: "Last item", bind: "end", enabled: () => !typing(), run: () => edge(true) },
    ],
  }))
  const paging = () =>
    library.selected()
      ? (library.document()?.pages ?? 0) > 1
      : library.listing().next !== null || library.offsets().length > 1
  return (
    <box flexDirection="column" flexGrow={1} flexShrink={1} minHeight={0}>
      {library.writing() ? (
        <box flexDirection="column" flexShrink={0}>
          <text fg={color.text}>
            <b>New note</b>
          </text>
          <text fg={color.muted} wrapMode="word">
            What should OpenCode remember? A later consolidation can use this note.
          </text>
          <textarea
            ref={(el) => {
              editor = el
            }}
            focused={!library.saving()}
            initialValue={library.draft()}
            height={4}
            textColor={color.text}
            onContentChange={() => library.setDraft(editor?.plainText ?? "")}
          />
          <text fg={color.muted}>{library.draft().length}/4000 characters</text>
          <box flexDirection="row" gap={2}>
            <text fg={color.text} onMouseUp={click(() => void library.save())}>
              {library.saving() ? "Saving…" : "[Ctrl+S] Save note"}
            </text>
            <text fg={color.muted} onMouseUp={click(back)}>
              [Ctrl+G] Back
            </text>
          </box>
        </box>
      ) : library.selected() ? (
        <box flexDirection="column" flexShrink={0}>
          <text fg={color.muted} onMouseUp={click(back)}>
            ‹ Library (Backspace)
          </text>
          {library.readerLabel() || library.selected()?.date ? (
            <text fg={color.muted}>
              {[library.readerLabel(), library.selected()?.date].filter(Boolean).join(" · ")}
            </text>
          ) : (
            <box />
          )}
          <text fg={color.text} wrapMode="word">
            <b>{library.selected()?.title}</b>
          </text>
          {library.selected()?.sessionID ? (
            <text fg={color.text} onMouseUp={click(source)}>
              [s] Open source conversation
            </text>
          ) : (
            <box />
          )}
        </box>
      ) : (
        <box flexDirection="column" flexShrink={0}>
          <box flexDirection="row" justifyContent="space-between">
            <text fg={color.muted}>All projects · Memory {props.version.toUpperCase()}</text>
            <text
              fg={color.text}
              onMouseUp={click(() => {
                if (!props.offline) library.newNote()
              })}
            >
              [n] New note
            </text>
          </box>
          {props.version === "v2" ? (
            <text fg={color.muted} wrapMode="word">
              {summaryGuidance}
            </text>
          ) : (
            <box />
          )}
          {searching() ? (
            <input
              focused
              value={library.query()}
              maxLength={200}
              placeholder="Search memory…"
              onSubmit={(value) => filter(library.collection(), value)}
            />
          ) : (
            <text
              fg={color.text}
              onMouseUp={click(find)}
              wrapMode="word"
            >{`[/] ${library.query() ? `Search: ${library.query()}` : "Search memory"}`}</text>
          )}
          <box flexDirection="row" gap={1} flexWrap="wrap">
            <For each={library.collections()}>
              {(kind, i) => (
                <text
                  fg={kind === library.collection() ? color.selectedText : color.muted}
                  bg={kind === library.collection() ? color.selectedBg : undefined}
                  onMouseUp={click(() => filter(kind, library.query()))}
                >{`${i() + 1} ${collectionLabels[kind]}`}</text>
              )}
            </For>
          </box>
        </box>
      )}
      <scrollbox
        ref={(value) => {
          scroll = value
        }}
        scrollX={false}
        flexGrow={1}
        flexShrink={1}
        minHeight={0}
      >
        {library.writing() ? (
          <box />
        ) : library.selected() ? (
          <text fg={color.text} wrapMode="word" selectable>
            {library.readerText()}
          </text>
        ) : (
          <box flexDirection="column">
            <For each={entries()}>
              {(item, i) => (
                <box
                  id={`memory-item-${i()}`}
                  flexDirection="column"
                  flexShrink={0}
                  backgroundColor={cursor() === i() ? color.selectedBg : undefined}
                  onMouseUp={click(() => open(i()))}
                >
                  <text
                    fg={cursor() === i() ? color.selectedText : color.text}
                    wrapMode="word"
                  >{`${cursor() === i() ? "›" : " "} ${item.title}`}</text>
                  <text
                    fg={cursor() === i() ? color.selectedText : color.muted}
                    truncate
                  >{`  ${[item.kind !== "summary" && item.kind !== "handbook" && libraryItemLabel(item.kind, props.version), item.date, item.excerpt].filter(Boolean).join(" · ")}`}</text>
                </box>
              )}
            </For>
            {!library.busy() && !library.error() && !entries().length ? (
              <text fg={color.muted} wrapMode="word">
                {library.query()
                  ? `No matches for “${library.query()}”. Press / to change your search.`
                  : emptyLibraryText(library.collection(), props.version)}
              </text>
            ) : (
              <box />
            )}
          </box>
        )}
        {library.error() ? (
          <text fg={color.error} wrapMode="word">
            {library.error()}
          </text>
        ) : (
          <box />
        )}
        {library.notice() || library.busy() ? (
          <text fg={color.muted} wrapMode="word">
            {library.busy() ? "Loading memory…" : library.notice()}
          </text>
        ) : (
          <box />
        )}
      </scrollbox>
      {paging() && !typing() ? (
        <box flexDirection="row" gap={1} flexShrink={0}>
          <text fg={color.muted} onMouseUp={click(() => flip(-1))}>
            [ Previous
          </text>
          <text fg={color.text}>
            {library.selected()
              ? `${library.page() + 1}/${library.document()?.pages ?? "…"}`
              : `Page ${library.offsets().length}`}
          </text>
          <text fg={color.muted} onMouseUp={click(() => flip(1))}>
            Next ]
          </text>
        </box>
      ) : (
        <box />
      )}
      <text fg={color.muted} flexShrink={0}>
        {searching()
          ? "Enter search · Ctrl+G cancel"
          : typing()
            ? ""
            : library.selected()
              ? "↑↓ scroll · PgUp/PgDn page"
              : "↑↓ select · Enter open · Tab views"}
      </text>
    </box>
  )
}
