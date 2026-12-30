"use strict"

const ui = require("@opencode/ui")
const {
  collectionLabels,
  configRows,
  diagnosticRows,
  elapsed,
  emptyLibraryText,
  headline,
  isRunning,
  itemLabel,
  learnsFromConversation,
  retryPhases,
  usageRows,
} = require("./format")

const MUTED = Object.freeze({ size: 12, color: "text-weak", wrap: true })
const VALUE = Object.freeze({ size: 12, color: "text-base", wrap: true, selectable: true })

function toneColor(tone) {
  return tone === "danger"
    ? "status-danger"
    : tone === "warning"
      ? "status-warning"
      : tone === "accent"
        ? "accent"
        : "text-strong"
}

function button(view, text, onPress, props = {}) {
  return ui.button({
    text,
    size: "small",
    onPress: view.Handler(onPress),
    ...props,
  })
}

function rows(view, items) {
  return items.map((row, index) =>
    ui.row({ key: `row-${index}`, w: "full", justify: "between", align: "start", gap: 12, wrap: true, py: 4 }, [
      ui.text(String(row.label ?? ""), MUTED, { grow: 1, shrink: true }),
      ui.text(String(row.value ?? "—"), VALUE, { maxW: 280, textAlign: "end" }),
    ]),
  )
}

function section(title, children) {
  return ui.col({ w: "full", gap: 6 }, [
    ui.text(title, { size: 13, weight: "semibold", color: "text-strong" }),
    ...children,
  ])
}

function statusLine(model) {
  const library = model.library
  if (library.saving) return "Saving note…"
  if (library.busy || model.refreshing) return "Loading memory…"
  return library.notice || model.error
}

function renderLibrary(view, model) {
  const library = model.library
  const status = model.status
  const offline = model.unavailable || !status
  const version = status?.sessionVersion ?? "v2"
  const children = []

  if (library.writing || library.selected) {
    children.push(button(view, "← Back to library", () => model.back(), { variant: "ghost", disabled: library.saving }))
  }

  if (library.writing) {
    children.push(
      ui.text("New note", { size: 16, weight: "semibold" }),
      ui.text("What should OpenCode remember? You can also write a correction here.", MUTED),
      ui.field({
        editor: model.noteEditor,
        label: "Note",
        multiline: true,
        h: 140,
        w: "full",
        disabled: library.saving || offline,
        placeholder: "Write up to 4,000 characters…",
      }),
      ui.row({ w: "full", justify: "between", align: "center", gap: 8 }, [
        button(view, "Save note", () => model.saveNote(), {
          variant: "contrast",
          loading: library.saving,
          disabled:
            offline || library.saving || !model.noteEditor.Text().trim() || model.noteEditor.Text().length > 4000,
        }),
        ui.text(`${model.noteEditor.Text().length.toLocaleString()} / 4,000`, MUTED),
      ]),
      ui.text(
        `Saved in Memory ${version.toUpperCase()} across all projects. The summary updates on a later consolidation.`,
        MUTED,
      ),
    )
  } else if (library.selected) {
    const item = library.selected
    const document = library.document
    const label = itemLabel(item.kind, version)
    children.push(
      ui.text([label === item.title ? "" : label, item.date].filter(Boolean).join(" · "), MUTED),
      ui.text(item.title, { size: 16, weight: "semibold", wrap: true, selectable: true }),
      ui.row({ w: "full", gap: 6, wrap: true }, [
        model.canAddToDraft()
          ? button(view, document?.pages > 1 ? "Add page to draft" : "Add to draft", () => model.addToDraft(), {
              variant: "contrast",
              disabled: offline,
            })
          : null,
        item.sessionID ? button(view, "Open source conversation", () => model.openSource()) : null,
        button(view, "Copy path", () => model.copyPath()),
      ]),
    )
    if (document?.pages > 1) {
      children.push(
        ui.row({ w: "full", justify: "between", align: "center", gap: 6 }, [
          button(view, "Previous", () => model.changePage(-1), { disabled: offline || library.page === 0 }),
          ui.text(`Page ${library.page + 1} of ${document.pages}`, MUTED),
          button(view, "Next", () => model.changePage(1), {
            disabled: offline || library.page + 1 >= document.pages,
          }),
        ]),
      )
    }
    if (document) children.push(ui.markdown({ source: model.readerText(), w: "full", selectable: true }))
  } else {
    const collections = version === "v2" ? ["all", "note", "recap"] : ["all", "note", "skill", "recap"]
    const items = library.listing.items ?? []
    children.push(
      ui.row({ w: "full", justify: "between", align: "center", gap: 8 }, [
        ui.col({ grow: 1, shrink: true, gap: 2 }, [
          ui.text("Memory library", { size: 16, weight: "semibold" }),
          ui.text(`All projects · Memory ${version.toUpperCase()}`, MUTED),
        ]),
        button(view, "New note", () => model.newNote(), { variant: "contrast", disabled: offline }),
      ]),
      ui.text(
        version === "v2"
          ? "Learned guidance lives in the memory summary. Recaps link back to source conversations."
          : "Browse notes, learned skills, and session recaps.",
        MUTED,
      ),
      ui.field({
        editor: model.searchEditor,
        label: "Search memory",
        placeholder: version === "v2" ? "Search summary, notes and recaps…" : "Search notes, skills and recaps…",
        icon: "search",
        clearable: model.searchEditor.Text().length > 0,
        disabled: offline,
        onSubmit: view.Handler((event) => model.filter(library.collection, event.text ?? model.searchEditor.Text())),
      }),
      ui.row({ w: "full", gap: 6, wrap: true }, [
        button(view, "Search", () => model.filter(library.collection, model.searchEditor.Text()), {
          variant: "outline",
          disabled: offline,
        }),
        ...collections.map((collection) =>
          button(view, collectionLabels[collection], () => model.filter(collection, model.searchEditor.Text()), {
            variant: library.collection === collection ? "contrast" : "ghost",
            pressed: library.collection === collection,
            disabled: offline,
          }),
        ),
      ]),
    )

    if (items.length > 0) {
      children.push(
        ui.virtualList({
          w: "full",
          count: items.length,
          estimatedRowHeight: 76,
          version: model.changed.Version(),
          scrollY: false,
          gap: 6,
          rowKey: (index) => items[index]?.path ?? String(index),
          renderRow: (index) => {
            const item = items[index]
            return ui.col(
              {
                w: "full",
                pad: 10,
                gap: 3,
                fill: "surface-1",
                hover: "surface-hover",
                border: "border-weak",
                radius: 6,
                role: "button",
                label: item.title,
                focusable: true,
                disabled: offline,
                onPress: view.Handler(() => model.openItem(item)),
              },
              [
                ui.text(`${itemLabel(item.kind, version)}${item.date ? ` · ${item.date}` : ""}`, MUTED),
                ui.text(item.title, { weight: "semibold", wrap: true }),
                item.excerpt && item.excerpt !== item.title ? ui.text(item.excerpt, MUTED, { maxLines: 2 }) : null,
              ],
            )
          },
        }),
      )
    } else if (!library.busy && !library.error) {
      children.push(
        ui.text(
          library.query ? `No matches for “${library.query}”.` : emptyLibraryText(library.collection, version),
          MUTED,
        ),
      )
      if (library.query) {
        children.push(button(view, "Clear search", () => model.filter(library.collection, ""), { variant: "outline" }))
      }
    }

    if (library.offsets.length > 1 || library.listing.next !== null) {
      children.push(
        ui.row({ w: "full", justify: "between", align: "center", gap: 6 }, [
          button(view, "Previous", () => model.listPage(false), {
            disabled: offline || library.busy || library.offsets.length <= 1,
          }),
          ui.text(`Page ${library.offsets.length}`, MUTED),
          button(view, "Next", () => model.listPage(true), {
            disabled: offline || library.busy || library.listing.next === null,
          }),
        ]),
      )
    }
  }

  const line = statusLine(model)
  if (line) children.push(ui.text(line, { size: 12, color: "text-weak", wrap: true, role: "status" }))
  if (library.error) {
    children.push(ui.text(library.error, { size: 12, color: "status-danger", wrap: true, role: "alert" }))
    if (!library.writing) {
      children.push(button(view, "Try again", () => model.refresh(), { disabled: offline }))
    }
  }
  return children
}

function renderActivity(view, model) {
  const status = model.status
  const now = model.updatedAt
  const summary = headline(status, model.unavailable, now)
  const running = isRunning(status, now)
  const disabled = model.unavailable || !status || !!model.busy || status?.activity === "stopping"
  const children = [
    ui.text(summary.title, {
      size: 16,
      weight: "semibold",
      color: toneColor(summary.tone),
      wrap: true,
      role: "status",
    }),
    ui.text(summary.description, MUTED),
  ]

  if (model.unavailable) {
    children.push(button(view, "Try connection again", () => model.refresh(), { loading: model.refreshing }))
  }
  if (status?.lastSuccessAt != null) {
    children.push(ui.text(`Last consolidated ${elapsed(status.lastSuccessAt, now)}`, MUTED))
  }
  if (status?.manualRetry && status.manualRetry.state !== "running") {
    children.push(ui.text(status.manualRetry.message, { size: 12, color: "text-base", wrap: true, role: "status" }))
  }

  const phases = retryPhases(status)
  if (phases.length > 0) {
    const retryDisabled = disabled || running || !status.generateMemories
    children.push(
      ui.row({ w: "full", gap: 6, wrap: true }, [
        ...phases.map((phase) =>
          button(
            view,
            phase === "extraction" && status.extractionBacklog?.historical ? "Retry next batch" : `Retry ${phase}`,
            () => model.retry(phase),
            {
              variant: "contrast",
              disabled:
                retryDisabled || (phase === "extraction" && status.extractionQueue && !status.extractionQueue.ready),
              loading: model.busy === "retryFailed",
            },
          ),
        ),
        phases.includes("extraction") && status.extractionQueue?.multipleBatches && status.extractionQueue.ready
          ? button(
              view,
              `Retry all eligible (${status.extractionQueue.ready})`,
              () => model.retry("extraction", true),
              {
                disabled: retryDisabled,
              },
            )
          : null,
      ]),
    )
    if (!status.generateMemories || running || (status.extractionQueue && !status.extractionQueue.ready)) {
      children.push(
        ui.text(
          !status.generateMemories
            ? "Turn on Learn from sessions to retry."
            : running
              ? "Wait for current memory work to finish before retrying."
              : "No extraction batch is ready yet.",
          MUTED,
        ),
      )
    }
  }

  if (status) {
    children.push(
      ui.col({ w: "full", gap: 6, pt: 4 }, [
        button(view, "Consolidate now", () => model.consolidateNow(), {
          variant: "outline",
          disabled: disabled || running || !status.generateMemories,
          loading: model.busy === "consolidateNow",
        }),
        ui.text(
          running
            ? "Available when current memory work finishes."
            : status.generateMemories
              ? "Skip the consolidation cooldown. Session eligibility and retry limits still apply."
              : "Turn on Learn from sessions first.",
          MUTED,
        ),
      ]),
    )

    const warnings = [
      ...(status.warnings ?? []),
      ...(status.notices ?? []).map((notice) => {
        const version = notice.version ? `${notice.version.toUpperCase()}: ` : ""
        return `${version}${notice.detail ?? notice.kind}`
      }),
    ]
    children.push(
      section("Diagnostics", rows(view, diagnosticRows(status, now))),
      ...(warnings.length > 0
        ? [
            section(
              "Warnings",
              warnings.map((warning) =>
                ui.text(warning, { size: 12, color: "status-warning", wrap: true, selectable: true }),
              ),
            ),
          ]
        : []),
      section("Context usage", [
        ...rows(view, usageRows(status, model.sessionID)),
        ui.text("Token counts are estimates; prompt-cache savings depend on the provider.", MUTED),
      ]),
      section("Setup", rows(view, configRows(status))),
    )
  }
  return children
}

function renderSettings(view, model) {
  const status = model.status
  if (!status) return [ui.text("Loading memory settings…", MUTED)]
  const disabled = model.unavailable || !!model.busy || status.activity === "stopping"
  const running = isRunning(status, model.updatedAt)
  return [
    ui.text("All projects", { size: 16, weight: "semibold" }),
    ui.text("These switches apply until the server restarts.", MUTED),
    ui.settingsList({ w: "full" }, [
      ui.settingsRow(
        {
          id: "use-memories",
          title: "Use memories",
          description: "Use learned context and memory lookup in conversations.",
        },
        ui.switch({
          label: "Use memories",
          checked: status.useMemories,
          disabled,
          onChange: view.Handler((event) => model.setOption("use_memories", !!event.checked)),
        }),
      ),
      ui.settingsRow(
        {
          id: "generate-memories",
          title: "Learn from sessions",
          description: "Learn from eligible idle conversations.",
        },
        ui.switch({
          label: "Learn from sessions",
          checked: status.generateMemories,
          disabled,
          onChange: view.Handler((event) => model.setOption("generate_memories", !!event.checked)),
        }),
      ),
    ]),
    section("Reset memory", [
      ui.text(
        running
          ? "Wait for current memory work to finish."
          : "Erase learned memories and notes across all projects. You will be asked to confirm.",
        MUTED,
      ),
      button(view, "Reset memory…", () => model.resetMemory(), {
        variant: "danger",
        disabled: disabled || running,
        loading: model.busy === "resetMemory",
      }),
    ]),
  ]
}

function renderPanel(view, model, props = {}) {
  const key = `memory-${model?.server}-${model?.sessionID ?? "global"}-${props.placement ?? "side"}`
  if (!model) return view.Memo(key, "loading", () => ui.text("Loading memory…", MUTED, { pad: 16 }))
  const version = [
    model.changed.Version(),
    model.searchEditor.Version(),
    model.noteEditor.Version(),
    props.active === false ? 0 : 1,
    props.width ?? 0,
  ].join(":")
  return view.Memo(key, version, () => {
    const status = model.status
    const tabs = status?.libraryRevision === undefined ? ["Activity", "Settings"] : ["Library", "Activity", "Settings"]
    const tab = tabs.includes(model.tab) ? model.tab : tabs[0]
    const summary = headline(status, model.unavailable, model.updatedAt)
    const sessionDisabled = model.unavailable || !status || !!model.busy || status.activity === "stopping"
    const body =
      tab === "Library"
        ? renderLibrary(view, model)
        : tab === "Activity"
          ? renderActivity(view, model)
          : renderSettings(view, model)

    return ui.col({ w: "full", h: "full", minH: 0, fill: "bg-base" }, [
      model.sessionID && status
        ? ui.col({ w: "full", px: 16, py: 8, gap: 4, border: "border-weak" }, [
            ui.row({ w: "full", justify: "between", align: "center", gap: 8 }, [
              ui.col({ grow: 1, shrink: true, gap: 2 }, [
                ui.text("Learn from this conversation", { size: 13, weight: "medium" }),
                ui.text(
                  !status.generateMemories
                    ? "Learning paused for all projects."
                    : status.sessionMode === "polluted"
                      ? "Excluded after external context."
                      : "Saved across restarts.",
                  MUTED,
                ),
              ]),
              ui.switch({
                label: "Learn from this conversation",
                checked: learnsFromConversation(status),
                disabled: sessionDisabled,
                onChange: view.Handler((event) => model.setSessionMode(!!event.checked)),
              }),
            ]),
          ])
        : null,
      ui.row({ w: "full", px: 12, gap: 4, wrap: true, border: "border-weak" }, [
        ...tabs.map((name) =>
          button(view, name, () => model.setTab(name), {
            variant: tab === name ? "contrast" : "ghost",
            pressed: tab === name,
          }),
        ),
      ]),
      ui.col({ w: "full", grow: 1, minH: 0, scrollY: true, pad: 16, gap: 12 }, body),
      ui.row({ w: "full", px: 12, py: 6, justify: "between", align: "center", gap: 8, border: "border-weak" }, [
        ui.box(
          {
            grow: 1,
            shrink: true,
            role: "button",
            label: `View activity: ${summary.title}`,
            focusable: true,
            onPress: view.Handler(() => model.setTab("Activity")),
          },
          [ui.text(summary.title, { size: 12, color: toneColor(summary.tone), wrap: true, role: "status" })],
        ),
        button(view, "Refresh", () => model.refresh(), {
          variant: "ghost",
          icon: "rotate-cw",
          loading: model.refreshing,
          label: "Refresh memory status",
        }),
      ]),
    ])
  })
}

module.exports = { renderPanel, renderActivity, renderLibrary, renderSettings }
