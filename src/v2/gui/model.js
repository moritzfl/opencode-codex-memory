"use strict"

const { isRunning, isStatus, readerBody } = require("./format")

function message(error) {
  return error instanceof Error ? error.message : String(error)
}

/** Create the cached, synchronous view state for one session or Home on one server. */
function createModel(ctx, services, rpc, sessionID, directory, server) {
  const callRpc = (method, input, timeout) => rpc(method, input, timeout, directory, server)
  const changed = ctx.CreateSignal()
  const searchEditor = ctx.CreateEditor()
  const noteEditor = ctx.CreateEditor()
  const now = () => services.System.Now()
  let disposed = false
  let statusRequest = 0
  let libraryRequest = 0

  // Restored panels can read before routing finishes. Actions also require the
  // originating conversation to still be the one shown in the window.
  const onServer = () => !disposed && services.Servers.Current() === server
  function active() {
    if (!onServer()) return false
    if (!sessionID) return services.Dialog.IsOpen("memory-global")
    const session = services.Sessions.Routed()
    return session?.serverId === server && session.id === sessionID
  }

  const model = {
    sessionID,
    server,
    changed,
    searchEditor,
    noteEditor,
    status: null,
    unavailable: false,
    refreshing: false,
    updatedAt: now(),
    busy: null,
    error: "",
    tab: "Library",
    library: {
      collection: "all",
      query: "",
      listing: { items: [], next: null },
      offsets: [0],
      selected: null,
      document: null,
      page: 0,
      writing: false,
      busy: false,
      saving: false,
      error: "",
      notice: "",
    },
  }

  function fire() {
    if (!disposed) changed.Fire()
  }

  function spawn(callback) {
    return task.spawn(async () => {
      if (disposed) return
      try {
        await callback()
      } catch (error) {
        if (!disposed) {
          model.error = message(error)
          fire()
        }
      }
    })
  }

  function scope() {
    return {
      ...(sessionID ? { sessionID } : {}),
      expectedVersion: model.status?.sessionVersion,
    }
  }

  function effectiveTab() {
    return model.tab === "Library" && model.status?.libraryRevision === undefined ? "Activity" : model.tab
  }

  function resetLibrary() {
    libraryRequest++
    model.library.collection = "all"
    model.library.query = ""
    model.library.listing = { items: [], next: null }
    model.library.offsets = [0]
    model.library.selected = null
    model.library.document = null
    model.library.page = 0
    model.library.writing = false
    model.library.busy = false
    model.library.saving = false
    model.library.error = ""
    model.library.notice = ""
    searchEditor.SetText("")
    noteEditor.SetText("")
  }

  async function refreshStatus() {
    if (!onServer()) return false
    const request = ++statusRequest
    model.refreshing = true
    model.error = ""
    fire()
    try {
      const status = await callRpc("status", sessionID ? { sessionID } : {}, 5)
      if (!onServer() || request !== statusRequest) return false
      if (!isStatus(status)) throw new Error("The memory service returned an invalid status.")
      const previousVersion = model.status?.sessionVersion
      model.status = status
      model.updatedAt = now()
      model.unavailable = false
      if (previousVersion && previousVersion !== status.sessionVersion) resetLibrary()
      return true
    } catch (error) {
      if (onServer() && request === statusRequest) {
        model.unavailable = true
        model.error = message(error)
      }
      return false
    } finally {
      if (!disposed && request === statusRequest) {
        model.refreshing = false
        fire()
      }
    }
  }

  async function refreshLibrary() {
    const library = model.library
    if (
      !onServer() ||
      !model.status ||
      model.status.libraryRevision === undefined ||
      effectiveTab() !== "Library" ||
      library.writing
    ) {
      library.busy = false
      return
    }
    const request = ++libraryRequest
    const selected = library.selected
    const expectedVersion = model.status.sessionVersion
    const input = {
      ...scope(),
      ...(selected
        ? { path: selected.path, page: library.page }
        : {
            collection: library.collection,
            query: library.query,
            offset: library.offsets[library.offsets.length - 1] ?? 0,
          }),
    }
    library.busy = true
    library.error = ""
    fire()
    try {
      const output = await callRpc(selected ? "readMemoryItem" : "listMemory", input, 15)
      if (!onServer() || request !== libraryRequest || model.status?.sessionVersion !== expectedVersion) return
      if (selected) {
        if (!output || typeof output.text !== "string" || !Number.isInteger(output.pages)) {
          throw new Error("The memory service returned an invalid document.")
        }
        library.document = output
      } else {
        if (!output || !Array.isArray(output.items)) {
          throw new Error("The memory service returned an invalid library listing.")
        }
        library.listing = { items: output.items, next: output.next ?? null }
      }
    } catch (error) {
      if (onServer() && request === libraryRequest) {
        if (selected) library.document = null
        library.error = `Couldn’t load ${selected ? "this item" : "the library"}. ${message(error)}`
      }
    } finally {
      if (!disposed && request === libraryRequest) {
        library.busy = false
        fire()
      }
    }
  }

  async function refresh() {
    if (await refreshStatus()) await refreshLibrary()
  }

  model.refresh = () => spawn(refresh)

  model.setTab = (tab) => {
    if (model.tab === tab) return
    model.tab = tab
    model.error = ""
    fire()
    if (tab === "Library") spawn(refreshLibrary)
  }

  function canApply(method) {
    return (
      active() &&
      !model.busy &&
      !model.library.saving &&
      !model.unavailable &&
      model.status &&
      model.status.activity !== "stopping" &&
      (method === "setOption" || method === "setSessionMode" || !isRunning(model.status, now()))
    )
  }

  model.apply = (method, input = {}, success) =>
    spawn(async () => {
      if (!canApply(method)) return
      if (method === "resetMemory") {
        const confirmed = await services.Dialog.ConfirmAsync({
          title: "Reset memory?",
          body: `Server: ${server}\n\nThis permanently erases all learned memories and notes across projects and memory versions. Session learning preferences are kept.`,
          confirmLabel: "Reset memory",
          cancelLabel: "Cancel",
          destructive: true,
        })
        if (!confirmed || !canApply(method)) return
        input = { confirm: true }
      }
      model.busy = method
      model.error = ""
      fire()
      try {
        const output = await callRpc(method, input, 10)
        if (disposed) return
        const ok = method === "consolidateNow" ? output?.status === "started" : output?.ok === true
        if (!ok) throw new Error(output?.message || "The server did not apply the request.")
        if (method === "resetMemory") resetLibrary()
        if (!active()) return
        if (success) services.Toast.Success(success)
        await refresh()
      } catch (error) {
        if (!disposed) {
          model.error = message(error)
          if (active()) {
            services.Toast.Error(
              method === "retryFailed" ? "Couldn’t start memory retry" : "Memory change failed",
              message(error),
            )
          }
        }
      } finally {
        if (!disposed) {
          model.busy = null
          fire()
        }
      }
    })

  model.setOption = (key, value) =>
    model.apply(
      "setOption",
      { key, value },
      key === "use_memories"
        ? value
          ? "Memory recall turned on."
          : "Memory recall turned off."
        : value
          ? "Learning resumed."
          : "Learning paused.",
    )

  model.setSessionMode = (enabled) =>
    sessionID
      ? model.apply(
          "setSessionMode",
          { sessionID, mode: enabled ? "enabled" : "disabled" },
          enabled ? "Conversation eligible when global learning is on." : "Conversation excluded from future learning.",
        )
      : undefined

  model.consolidateNow = () => model.apply("consolidateNow", {}, "Memory update started.")
  model.retry = (phase, all = false) => model.apply("retryFailed", { phase, ...(all ? { all: true } : {}) })
  model.resetMemory = () => model.apply("resetMemory", {}, "Memory reset complete.")

  model.filter = (collection, query) => {
    const library = model.library
    libraryRequest++
    library.collection = collection
    library.query = String(query ?? "")
      .trim()
      .slice(0, 200)
    library.listing = { items: [], next: null }
    library.offsets = [0]
    library.selected = null
    library.document = null
    library.writing = false
    library.error = ""
    library.notice = ""
    if (searchEditor.Text() !== library.query) searchEditor.SetText(library.query)
    fire()
    spawn(refreshLibrary)
  }

  model.openItem = (item, page = item.page ?? 0) => {
    const library = model.library
    libraryRequest++
    library.selected = item
    library.page = Math.max(0, page)
    library.document = null
    library.writing = false
    library.error = ""
    library.notice = ""
    fire()
    spawn(refreshLibrary)
  }

  model.back = () => {
    const library = model.library
    if (library.saving) return
    libraryRequest++
    library.selected = null
    library.document = null
    library.writing = false
    library.error = ""
    library.notice = ""
    fire()
    spawn(refreshLibrary)
  }

  model.newNote = () => {
    const library = model.library
    libraryRequest++
    library.selected = null
    library.document = null
    library.writing = true
    library.busy = false
    library.error = ""
    library.notice = ""
    noteEditor.SetText("")
    fire()
  }

  model.saveNote = () =>
    spawn(async () => {
      const library = model.library
      const note = noteEditor.Text().trim()
      if (
        !active() ||
        !library.writing ||
        library.saving ||
        model.busy ||
        model.unavailable ||
        model.status?.libraryRevision === undefined
      ) {
        return
      }
      if (!note || note.length > 4000) {
        library.error = "Enter a note of 1–4,000 characters."
        fire()
        return
      }
      const expectedVersion = model.status.sessionVersion
      library.saving = true
      library.error = ""
      fire()
      try {
        const item = await callRpc("saveNote", { ...scope(), note }, 10)
        if (disposed || model.status?.sessionVersion !== expectedVersion) return
        if (!item || typeof item.path !== "string") throw new Error("The server did not return the saved note.")
        noteEditor.SetText("")
        searchEditor.SetText("")
        library.collection = "note"
        library.query = ""
        library.offsets = [0]
        library.listing = { items: [], next: null }
        library.selected = item
        library.page = item.page ?? 0
        library.document = null
        library.writing = false
        library.notice = "Note saved. A later consolidation can use it."
        fire()
        if (!active()) return
        services.Toast.Success("Note saved.")
        await refresh()
      } catch (error) {
        if (!disposed) {
          library.error = `Save not confirmed. Check Notes before trying again. ${message(error)}`
          if (active()) services.Toast.Error("Couldn’t save note", message(error))
        }
      } finally {
        if (!disposed) {
          library.saving = false
          fire()
        }
      }
    })

  model.listPage = (next) => {
    const library = model.library
    const offset = library.listing.next
    if (library.busy || (next ? offset === null : library.offsets.length <= 1)) return
    libraryRequest++
    library.offsets = next ? [...library.offsets, offset] : library.offsets.slice(0, -1)
    fire()
    spawn(refreshLibrary)
  }

  model.changePage = (delta) => {
    const library = model.library
    if (!library.selected || library.busy) return
    const page = library.page + delta
    if (page < 0 || (library.document && page >= library.document.pages)) return
    library.page = page
    library.document = null
    fire()
    spawn(refreshLibrary)
  }

  model.readerText = () => {
    const library = model.library
    return library.selected && library.document ? readerBody(library.selected, library.document.text, library.page) : ""
  }

  model.copyPath = () => {
    const item = model.library.selected
    if (!item || !active()) return
    try {
      services.System.CopyText(item.path)
      services.Toast.Success("Memory path copied.")
    } catch (error) {
      services.Toast.Error("Couldn’t copy the path.", message(error))
    }
  }

  model.openSource = () => {
    const id = model.library.selected?.sessionID
    if (!id || !active()) return
    services.Tabs.Open({ server, sessionId: id, focus: true })
    if (!sessionID) services.Dialog.Close()
  }

  model.canAddToDraft = () =>
    !!(
      model.library.selected &&
      model.library.document &&
      active() &&
      services.Composer.Active() &&
      services.Composer.Quotable()
    )

  model.addToDraft = () => {
    const item = model.library.selected
    const document = model.library.document
    if (!item || !document || !model.canAddToDraft()) return
    services.Composer.AttachQuote({
      text: model.readerText(),
      label: item.title,
      source: `memory file ${item.path}${document.pages > 1 ? ` (page ${model.library.page + 1})` : ""}`,
      focus: true,
    })
    services.Toast.Success("Memory added to your draft.")
    if (!sessionID) services.Dialog.Close()
  }

  searchEditor.Changed.Connect(() => fire())
  noteEditor.Changed.Connect(() => fire())
  ctx.Disposing.Connect(() => {
    disposed = true
    statusRequest++
    libraryRequest++
  })

  return model
}

module.exports = { createModel, message }
