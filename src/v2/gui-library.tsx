/** @jsxImportSource solid-js */
import type { Context } from "@opencode/plugin/gui"
import { createEffect, createMemo, createSignal, createUniqueId, For, on, onCleanup, Show } from "solid-js"
import { collectionLabels, type Collection, type LibraryItem } from "./library-rpc.js"
import { emptyLibraryText, libraryItemLabel, summaryGuidance, type PanelLibrary } from "./panel-library.js"

export function LibraryView(props: {
  ctx: Context
  library: PanelLibrary
  version: string
  sessionID?: string
  offline: boolean
  onNavigate?: () => void
}) {
  const { ctx, library } = props
  const ui = ctx.ui
  const noteID = createUniqueId()
  const [text, setText] = createSignal(library.query())
  let timer: ReturnType<typeof setTimeout> | undefined
  let root: HTMLElement | undefined
  onCleanup(() => clearTimeout(timer))
  createEffect(on(library.query, setText))
  function filter(kind: Collection, query: string) {
    clearTimeout(timer)
    library.filter(kind, query)
  }
  async function back() {
    const path = library.selected()?.path
    await library.back()
    if (root?.isConnected && !library.selected() && !library.writing()) {
      const buttons = root?.querySelectorAll<HTMLButtonElement>("button[data-path]")
      const previous = Array.from(buttons ?? []).find((button) => button.dataset.path === path)
      ;(previous ?? root?.querySelector<HTMLButtonElement>(".oc-memory-new"))?.focus()
    }
  }
  const source = () => {
    const id = library.selected()?.sessionID
    const server = ctx.servers.list().find((id) => ctx.servers.get(id)?.builtin)
    if (server && id) {
      ctx.tabs.open({ server, id }, { focus: true })
      props.onNavigate?.()
    }
  }
  const changePage = (delta: number) => {
    const item = library.selected()
    if (item) library.open(item, library.page() + delta)
  }
  async function changeListPage(next: boolean) {
    await library.listPage(next)
    if (!library.selected() && !library.writing()) root?.querySelector<HTMLButtonElement>("button[data-path]")?.focus()
  }
  const composer = () =>
    props.sessionID && ctx.sessions.current()?.id === props.sessionID ? ctx.screen.current()?.composer : undefined
  function addToDraft() {
    const target = composer()
    const doc = library.document()
    const item = library.selected()
    if (!target?.quotable?.() || !doc || !item) return
    target.attach({
      type: "quote",
      commentID: crypto.randomUUID(),
      text: doc.text,
      source: {
        label: item.title,
        icon: "brain",
        subject: `memory file ${item.path}${doc.pages > 1 ? ` (page ${library.page() + 1})` : ""}`,
      },
    })
    target.focus()
    ctx.toast.show({ title: "Memory added to your draft.", variant: "success" })
  }
  const compact = (item: LibraryItem) => !library.query() && (item.kind === "summary" || item.kind === "handbook")
  const references = createMemo(() => library.listing().items.filter(compact))
  const results = createMemo(() => library.listing().items.filter((item) => !compact(item)))
  return (
    <section class="oc-memory-library" aria-label="Memory library" ref={root}>
      <Show when={library.writing() || library.selected()}>
        <button
          type="button"
          class="oc-memory-back"
          disabled={library.saving()}
          onClick={back}
          ref={(el) => queueMicrotask(() => el.focus())}
        >
          ← Back to library
        </button>
      </Show>
      {library.writing() ? (
        <form
          class="oc-memory-note-form"
          onSubmit={(event) => {
            event.preventDefault()
            void library.save()
          }}
        >
          <label for={noteID}>
            <strong>New note</strong>
          </label>
          <p>What should OpenCode remember? You can also write a correction here.</p>
          <textarea
            id={noteID}
            rows={6}
            maxLength={4000}
            value={library.draft()}
            disabled={library.saving()}
            onInput={(event) => library.setDraft(event.currentTarget.value)}
            ref={(el) => queueMicrotask(() => el.focus())}
          />
          <div class="oc-memory-library-line">
            <ui.Button
              type="submit"
              size="small"
              variant="contrast"
              disabled={props.offline || library.saving() || !library.draft().trim()}
            >
              Save note
            </ui.Button>
            <small>{library.draft().length.toLocaleString()} / 4,000</small>
          </div>
          <p>
            Saved in Memory {props.version.toUpperCase()} across all projects. The summary updates on a later
            consolidation.
          </p>
        </form>
      ) : library.selected() ? (
        <article class="oc-memory-reader">
          <Show when={library.readerLabel() || library.selected()?.date}>
            <div class="oc-memory-eyebrow">
              {[library.readerLabel(), library.selected()?.date].filter(Boolean).join(" · ")}
            </div>
          </Show>
          <h3>{library.selected()?.title}</h3>
          <div class="oc-memory-reader-actions">
            <Show when={composer()?.quotable?.() && library.document()}>
              {(doc) => (
                <ui.Button size="small" variant="contrast" disabled={props.offline} onClick={addToDraft}>
                  {doc().pages > 1 ? "Add page to draft" : "Add to draft"}
                </ui.Button>
              )}
            </Show>
            <Show when={library.selected()?.sessionID}>
              <ui.Button size="small" onClick={source}>
                Open source conversation
              </ui.Button>
            </Show>
            <ui.Button
              size="small"
              onClick={async () => {
                const item = library.selected()
                if (!item) return
                try {
                  await ctx.system.copy(item.path)
                  ctx.toast.show({ title: "Memory path copied.", variant: "success" })
                } catch {
                  ctx.toast.show({ title: "Couldn’t copy the path.", variant: "error" })
                }
              }}
            >
              Copy path
            </ui.Button>
          </div>
          <Show when={library.document()}>
            {(doc) => (
              <>
                <Show when={doc().pages > 1}>
                  <nav aria-label="Document pages" class="oc-memory-paging">
                    <ui.Button
                      size="small"
                      disabled={props.offline || library.page() === 0}
                      onClick={() => changePage(-1)}
                    >
                      Previous
                    </ui.Button>
                    <span>
                      Page {library.page() + 1} of {doc().pages}
                    </span>
                    <ui.Button
                      size="small"
                      disabled={props.offline || library.page() + 1 >= doc().pages}
                      onClick={() => changePage(1)}
                    >
                      Next
                    </ui.Button>
                  </nav>
                </Show>
                {ui.Markdown ? <ui.Markdown text={library.readerText()} /> : <pre>{library.readerText()}</pre>}
              </>
            )}
          </Show>
        </article>
      ) : (
        <>
          <div class="oc-memory-library-line">
            <div>
              <h3>Memory library</h3>
              <p>All projects · Memory {props.version.toUpperCase()}</p>
            </div>
            <ui.Button
              size="small"
              variant="contrast"
              class="oc-memory-new"
              disabled={props.offline}
              onClick={() => {
                clearTimeout(timer)
                library.newNote()
              }}
            >
              New note
            </ui.Button>
          </div>
          <Show when={props.version === "v2"}>
            <p>{summaryGuidance} Recaps link back to source conversations.</p>
          </Show>
          <input
            type="search"
            aria-label="Search memory"
            placeholder={
              props.version === "v2" ? "Search summary, notes and recaps…" : "Search notes, skills and recaps…"
            }
            maxLength={200}
            value={text()}
            disabled={props.offline}
            onInput={(event) => {
              setText(event.currentTarget.value)
              clearTimeout(timer)
              timer = setTimeout(() => filter(library.collection(), text()), 300)
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault()
                filter(library.collection(), text())
              }
            }}
          />
          <div class="oc-memory-filters" role="group" aria-label="Filter by kind">
            <For each={library.collections()}>
              {(kind) => (
                <button
                  type="button"
                  aria-pressed={kind === library.collection()}
                  disabled={props.offline}
                  onClick={() => filter(kind, text())}
                >
                  {collectionLabels[kind]}
                </button>
              )}
            </For>
          </div>
          <Show when={references().length}>
            <div class="oc-memory-references" aria-label="Reference documents">
              <For each={references()}>
                {(item) => (
                  <button
                    type="button"
                    data-path={item.path}
                    disabled={props.offline}
                    onClick={() => {
                      clearTimeout(timer)
                      library.open(item)
                    }}
                  >
                    {item.title} ›
                  </button>
                )}
              </For>
            </div>
          </Show>
          <div class="oc-memory-items" aria-busy={library.busy()}>
            <For each={results()}>
              {(item) => (
                <button
                  type="button"
                  data-path={item.path}
                  disabled={props.offline}
                  onClick={() => {
                    clearTimeout(timer)
                    library.open(item)
                  }}
                >
                  <small>
                    {libraryItemLabel(item.kind, props.version)}
                    {item.date && ` · ${item.date}`}
                  </small>
                  <strong>{item.title}</strong>
                  <Show when={item.excerpt && item.excerpt !== item.title}>
                    <span>{item.excerpt}</span>
                  </Show>
                </button>
              )}
            </For>
          </div>
          <Show when={!library.busy() && !library.error() && !library.listing().items.length}>
            <p>
              {library.query()
                ? `No matches for “${library.query()}”.`
                : emptyLibraryText(library.collection(), props.version)}
            </p>
            <Show when={library.query()}>
              <ui.Button size="small" onClick={() => filter(library.collection(), "")}>
                Clear search
              </ui.Button>
            </Show>
          </Show>
          <Show when={library.offsets().length > 1 || library.listing().next !== null}>
            <nav aria-label="Library pages" class="oc-memory-paging">
              <ui.Button
                size="small"
                disabled={props.offline || library.busy() || library.offsets().length <= 1}
                onClick={() => void changeListPage(false)}
              >
                Previous
              </ui.Button>
              <span>Page {library.offsets().length}</span>
              <ui.Button
                size="small"
                disabled={props.offline || library.busy() || library.listing().next === null}
                onClick={() => void changeListPage(true)}
              >
                Next
              </ui.Button>
            </nav>
          </Show>
        </>
      )}
      <Show when={library.busy() || library.saving() || library.notice()}>
        <p role="status">{library.saving() ? "Saving note…" : library.busy() ? "Loading memory…" : library.notice()}</p>
      </Show>
      <Show when={library.error()}>
        <p role="alert">{library.error()}</p>
        <Show when={!library.writing()}>
          <ui.Button size="small" disabled={props.offline} onClick={() => void library.refresh()}>
            Try again
          </ui.Button>
        </Show>
      </Show>
    </section>
  )
}
