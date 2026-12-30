import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import path from "node:path"
import vm from "node:vm"

const root = path.resolve(import.meta.dirname, "..")
const guiRoot = path.join(root, "src", "v2", "gui")

type Signal = {
  Version: () => number
  Fire: (...args: any[]) => void
  Connect: (callback: (...args: any[]) => void) => { Disconnect: () => void }
}

function signal(): Signal {
  let version = 0
  const listeners = new Set<(...args: any[]) => void>()
  return {
    Version: () => version,
    Fire: (...args: any[]) => {
      version++
      for (const listener of listeners) listener(...args)
    },
    Connect: (callback) => {
      listeners.add(callback)
      return { Disconnect: () => listeners.delete(callback) }
    },
  }
}

function editor(initial = "") {
  let text = initial
  let version = 0
  const changed = signal()
  return {
    Text: () => text,
    SetText: (next: string) => {
      text = next
      version++
      changed.Fire(next)
    },
    Version: () => version,
    Changed: changed,
    Focus: () => {},
    Blur: () => {},
  }
}

function context(globals: Record<string, unknown> = {}) {
  return vm.createContext({
    console,
    ...globals,
  })
}

function loadModule(name: string, globals: Record<string, unknown> = {}, mocks: Record<string, unknown> = {}) {
  const cache = new Map<string, any>()
  const load = (file: string): any => {
    const resolved = path.resolve(file)
    if (cache.has(resolved)) return cache.get(resolved).exports
    const module = { exports: {} as any }
    cache.set(resolved, module)
    const localRequire = (id: string) => {
      if (id.startsWith(".")) return load(path.resolve(path.dirname(resolved), `${id}.js`))
      if (id in mocks) return mocks[id]
      throw new Error(`unexpected GUI dependency ${id}`)
    }
    const sandbox = context({
      module,
      exports: module.exports,
      require: localRequire,
      ...globals,
    })
    const source = fs.readFileSync(resolved, "utf8")
    new vm.Script(source, { filename: resolved }).runInContext(sandbox)
    return module.exports
  }
  return load(path.join(guiRoot, name))
}

const pluginMock = { defineWindow: (setup: unknown) => ({ setup }) }
const uiMock = new Proxy(
  {},
  {
    get:
      (_target, property: string) =>
      (...args: any[]) => ({ kind: property, args }),
  },
)

function findControl(node: any, label: string): any {
  if (node?.label === label || node?.text === label) return node
  for (const child of Array.isArray(node) ? node : (node?.args ?? [])) {
    const match = findControl(child, label)
    if (match) return match
  }
}

function status(overrides: Record<string, unknown> = {}) {
  return {
    libraryRevision: 1,
    activity: "idle",
    version: "v2",
    sessionVersion: "v2",
    dualWrite: false,
    v2ConsolidatedThreads: 20,
    v2Ready: true,
    minConsolidatedThreads: 20,
    pipelines: [],
    useMemories: true,
    generateMemories: true,
    extractModel: null,
    consolidationModel: null,
    codexImport: false,
    lastSuccessAt: null,
    retryAt: null,
    warnings: [],
    notices: [],
    manualRetry: null,
    sessionMode: null,
    memoryRoot: "/memory",
    injected: { sessionTokens: 0, sessionRequests: 0, totalTokens: 0, totalRequests: 0 },
    ...overrides,
  }
}

describe("OpenCode 2.6 Psychoscript GUI", () => {
  test("manifest requests only server-write and package points at it", () => {
    const manifest = fs.readFileSync(path.join(guiRoot, "plugin.toml"), "utf8")
    expect(manifest).toContain('id = "opencode-codex-memory"')
    expect(manifest).toContain('contract = "1.21"')
    expect(manifest).toContain('entry = "init.js"')
    expect(manifest).toContain('capabilities = ["server-write"]')
    expect(manifest).not.toContain("clipboard-read")
    const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"))
    expect(pkg.exports["./gui-experimental"]).toBe("./dist/gui/plugin.toml")
    expect(pkg.devDependencies.vite).toBeUndefined()
    expect(pkg.devDependencies["vite-plugin-solid"]).toBeUndefined()
  })

  test("RPC unwraps json.output and includes the target server and workspace directory", async () => {
    const calls: any[] = []
    const { createRpc, unwrapResponse } = loadModule("rpc.js")
    const rpc = createRpc({
      RpcAsync: async (...args: any[]) => {
        calls.push(args)
        return { ok: true, status: 200, json: { output: { ok: true } }, text: "" }
      },
    })
    await expect(rpc("status", { sessionID: "ses_1" }, 5, "/work/project", "local")).resolves.toEqual({ ok: true })
    expect(calls[0]).toEqual([
      "opencode-codex-memory",
      "status",
      { sessionID: "ses_1" },
      { server: "local", timeout: 5, directory: "/work/project" },
    ])
    await rpc("status", {}, 5, () => "/home/project", "ssh:dev")
    expect(calls[1][3]).toEqual({ server: "ssh:dev", timeout: 5, directory: "/home/project" })
    expect(() => unwrapResponse({ ok: true, json: { data: {} } }, "status")).toThrow(/envelope/)
    expect(() => unwrapResponse({ ok: false, status: 500, text: "broken" }, "status")).toThrow(/broken/)
  })

  test("model loads status/library, saves notes, copies paths, and confirms reset", async () => {
    const tasks: Promise<unknown>[] = []
    const task = {
      spawn: (callback: () => unknown) => {
        const result = Promise.resolve().then(callback)
        tasks.push(result)
        return { cancel: () => {} }
      },
    }
    const calls: { method: string; input: any; directory: unknown; server: string }[] = []
    const item = { path: "notes/one.md", kind: "note", title: "One", excerpt: "One", sessionID: "ses_source" }
    const rpc = async (method: string, input: any, _timeout: number, directory: unknown, server: string) => {
      calls.push({ method, input, directory, server })
      if (method === "status") return status()
      if (method === "listMemory") return { items: [item], next: null }
      if (method === "readMemoryItem") return { text: "# One\n\nRemember this", pages: 1 }
      if (method === "saveNote") return item
      if (method === "resetMemory") return { ok: true, message: "reset" }
      return { ok: true }
    }
    const disposing = signal()
    const ctx = {
      CreateSignal: signal,
      CreateEditor: () => editor(),
      Disposing: disposing,
    }
    const copied: string[] = []
    const opened: any[] = []
    const confirmations: any[] = []
    let current = "ssh:dev"
    let confirm = () => false
    const services = {
      Servers: { Current: () => current },
      Sessions: { Routed: () => ({ id: "ses_1", serverId: current }) },
      System: { Now: () => 1_000_000, CopyText: (text: string) => copied.push(text) },
      Toast: { Success: () => {}, Error: () => {} },
      Dialog: {
        ConfirmAsync: async (options: unknown) => {
          confirmations.push(options)
          return confirm()
        },
        Close: () => {},
      },
      Tabs: { Open: (options: unknown) => opened.push(options) },
      Composer: { Active: () => true, Quotable: () => true, AttachQuote: () => {}, Directory: () => "/home" },
    }
    const { createModel } = loadModule("model.js", { task })
    const model = createModel(ctx, services, rpc, "ses_1", "/work/project", current)
    const flush = async () => {
      while (tasks.length) await tasks.shift()
    }

    model.refresh()
    await flush()
    expect(model.status?.activity).toBe("idle")
    expect(model.library.listing.items).toEqual([item])
    expect(calls[0]).toMatchObject({ method: "status", directory: "/work/project" })
    expect(calls[1]).toMatchObject({ method: "listMemory", directory: "/work/project" })

    model.openItem(item)
    await flush()
    expect(model.readerText()).toBe("Remember this")
    model.copyPath()
    expect(copied).toEqual(["notes/one.md"])
    model.openSource()
    expect(opened).toEqual([{ server: "ssh:dev", sessionId: "ses_source", focus: true }])
    expect(model.canAddToDraft()).toBeTrue()
    current = "local"
    expect(model.canAddToDraft()).toBeFalse()
    model.openSource()
    model.copyPath()
    model.refresh()
    await flush()
    expect(opened).toHaveLength(1)
    expect(copied).toHaveLength(1)
    expect(calls.map((call) => call.method)).toEqual(["status", "listMemory", "readMemoryItem"])
    current = "ssh:dev"

    model.newNote()
    model.noteEditor.SetText("  A new memory  ")
    model.saveNote()
    await flush()
    expect(calls.some((call) => call.method === "saveNote" && call.input.note === "A new memory")).toBeTrue()
    expect(model.library.selected).toEqual(item)

    model.resetMemory()
    await flush()
    expect(calls.some((call) => call.method === "resetMemory")).toBeFalse()
    confirm = () => {
      current = "local"
      return true
    }
    model.resetMemory()
    await flush()
    expect(calls.some((call) => call.method === "resetMemory")).toBeFalse()
    current = "ssh:dev"
    confirm = () => true
    model.status = status({ pipelines: [] })
    model.resetMemory()
    await flush()
    expect(confirmations.length).toBe(3)
    expect(confirmations[2].body).toContain("Server: ssh:dev")
    expect(calls.some((call) => call.method === "resetMemory" && call.input.confirm === true)).toBeTrue()
    expect(calls.every((call) => call.server === "ssh:dev")).toBeTrue()
  })

  function setupWindow() {
    const tasks: Promise<unknown>[] = []
    const deferred: (() => unknown)[] = []
    const task = {
      spawn: (callback: () => unknown) => {
        const result = Promise.resolve().then(callback)
        tasks.push(result)
        return { cancel: () => {} }
      },
      defer: (callback: () => unknown) => {
        deferred.push(callback)
        return { cancel: () => {} }
      },
    }
    const contributions: Record<string, any> = {}
    const disposing = signal()
    const routedChanged = signal()
    const connected = signal()
    // A copied session ID must not reuse the other server's model or handlers.
    const local = { id: "ses_same", serverId: "local", directory: "/work/local" }
    const remote = { id: "ses_same", serverId: "ssh:dev", directory: "/work/remote" }
    const other = { ...remote, id: "ses_other" }
    const host = {
      current: local.serverId as string | null,
      routed: null as typeof local | null,
      dialogOpen: false,
    }
    const calls: any[] = []
    const events = signal()
    const flush = async () => {
      while (tasks.length) await tasks.shift()
    }
    const services: Record<string, any> = {
      Servers: { Current: () => host.current },
      Server: {
        RpcAsync: async (...args: any[]) => {
          calls.push(args)
          const method = args[1]
          const output =
            method === "status" ? status() : method === "listMemory" ? { items: [], next: null } : { ok: true }
          return { ok: true, json: { output }, text: "" }
        },
        OnEvent: (prefix: string, options?: { server?: string; allServers?: boolean }) => {
          expect(prefix).toBe("rpc.opencode-codex-memory.changed")
          if (options?.server || options?.allServers) throw new Error("Remote plugin cannot subscribe across servers")
          return events
        },
        Connected: connected,
      },
      Sessions: {
        Get: (id: string, server?: string) => {
          return [local, remote, other].find((s) => s.id === id && s.serverId === (server ?? host.current)) ?? null
        },
        Routed: () => host.routed,
        RoutedChanged: routedChanged,
      },
      Layout: { OpenPanel: () => {}, PanelState: () => "closed" },
      Dialog: {
        Open: () => (host.dialogOpen = true),
        Close: () => (host.dialogOpen = false),
        IsOpen: () => host.dialogOpen,
        ConfirmAsync: async () => false,
      },
      Tabs: {
        List: () => (host.routed ? [{ active: true, server: host.routed.serverId, sessionId: host.routed.id }] : []),
        Open: () => {},
        Changed: signal(),
      },
      Composer: { Directory: () => "/home/project", Active: () => false, Quotable: () => false },
      System: { Now: () => 1_000_000, CopyText: () => {} },
      Toast: { Success: () => {}, Error: () => {} },
    }
    const ctx = {
      id: "opencode-codex-memory",
      GetService: (name: string) => services[name],
      CreateSignal: signal,
      CreateEditor: () => editor(),
      Disposing: disposing,
      AddCommand: (spec: unknown) => (contributions.command = spec),
      AddPanel: (spec: unknown) => {
        contributions.panel = spec
        return { Refresh: () => {}, Withdraw: () => {} }
      },
      AddMenuItem: (spec: unknown) => (contributions.menu = spec),
      AddComposerPill: (spec: unknown) => (contributions.pill = spec),
      AddDialog: (spec: unknown) => {
        contributions.dialog = spec
        return { Refresh: () => {}, Withdraw: () => {} }
      },
    }
    const timers: (() => void)[] = []
    const entry = loadModule(
      "init.js",
      {
        task,
        setInterval: (callback: () => void) => {
          timers.push(callback)
          return 1
        },
        clearInterval: () => {},
      },
      { "@opencode/plugin": pluginMock, "@opencode/ui": uiMock },
    )
    entry.setup(ctx)
    expect(timers.length).toBe(1)
    const view = {
      Memo: (_key: string, _version: unknown, build: () => unknown) => build(),
      Handler: (fn: unknown) => fn,
    }
    return {
      contributions,
      local,
      remote,
      other,
      host,
      calls,
      events,
      services,
      flush,
      deferred,
      tick: timers[0]!,
      view,
    }
  }

  test("restored panels and Home keep memory on the originating server", async () => {
    const { contributions, local, remote, host, calls, events, services, flush, deferred, view } = setupWindow()
    expect(contributions.command.slash.name).toBe("memory-inspect")
    expect(contributions.panel.enabled(local.id)).toBeTrue()
    expect(contributions.panel.enabled("missing")).toBeFalse()
    expect(contributions.panel.render({}, { sessionId: "missing" })).toBeNull()
    expect(contributions.pill.show({ sessionId: "missing" })).toBeNull()
    const launchers = (sessionID: string) =>
      [contributions.panel, contributions.menu]
        .filter((item) => item && item.launcher !== false)
        .filter((item) => item.enabled?.(sessionID) ?? item.when?.(sessionID) ?? true)
    expect(launchers(local.id).map((item) => item.title)).toEqual(["Memory"])
    expect(launchers(local.id)[0].description).toBe("Saved memory, learning activity, and recall controls")
    expect(launchers("missing")).toHaveLength(0)

    contributions.panel.render(view, { sessionId: local.id })
    expect(deferred.length).toBe(1)
    host.current = remote.serverId
    deferred.shift()!()
    await flush()
    expect(calls).toHaveLength(0)
    host.current = local.serverId
    contributions.panel.render(view, { sessionId: local.id })
    deferred.shift()!()
    await flush()
    expect(calls[0][3]).toMatchObject({ server: "local", directory: local.directory })
    const render = () => contributions.panel.render(view, { sessionId: local.id })
    findControl(render(), "New note").onPress()
    findControl(render(), "Note").editor.SetText("Local draft")

    host.current = remote.serverId
    host.routed = remote
    // Desktop 2.7.0 omits serverId from the signal payload.
    services.Sessions.RoutedChanged.Fire({ id: remote.id, directory: remote.directory })
    await flush()
    expect(contributions.command.enabled()).toBeTrue()
    expect(launchers(remote.id).map((item) => item.title)).toEqual(["Memory"])
    expect(contributions.pill.show({ sessionId: remote.id })).toBeTruthy()
    expect(calls.at(-1)?.[3]).toMatchObject({ server: remote.serverId, directory: remote.directory })
    expect(findControl(render(), "Note")).toBeUndefined()
    const toggle = findControl(render(), "Learn from this conversation")
    toggle.onChange({ checked: false })
    await flush()
    const write = calls.find((call) => call[1] === "setSessionMode")
    expect(write?.[2]).toEqual({ sessionID: remote.id, mode: "disabled" })
    expect(write?.[3]).toMatchObject({ server: remote.serverId, directory: remote.directory })
    calls.length = 0
    events.Fire({ serverId: remote.serverId })
    await flush()
    expect(calls.map((call) => call[1])).toContain("status")
    expect(calls.every((call) => call[3].server === remote.serverId)).toBeTrue()

    host.routed = null
    services.Sessions.RoutedChanged.Fire(null)
    contributions.command.run()
    await flush()
    expect(calls.at(-1)?.[3]).toMatchObject({ server: remote.serverId, directory: "/home/project" })
    host.current = local.serverId
    services.Server.Connected.Fire(true)
    contributions.command.run()
    await flush()
    expect(calls.at(-1)?.[3]).toMatchObject({ server: "local", directory: "/home/project" })
  })

  test("a server switch alone refreshes the pill even when the session id and directory are unchanged", async () => {
    const { contributions, local, remote, host, calls, services, flush } = setupWindow()
    remote.directory = local.directory
    host.routed = local
    services.Sessions.RoutedChanged.Fire(local)
    await flush()
    calls.length = 0

    // RoutedChanged only tracks id and directory. Tabs.Changed also tracks the active server.
    host.routed = remote
    host.current = remote.serverId
    services.Tabs.Changed.Fire()
    await flush()
    expect(calls[0]?.[3]).toMatchObject({ server: remote.serverId, directory: remote.directory })
    expect(contributions.pill.show({ sessionId: remote.id }).label).toContain("Recall on")
    calls.length = 0
    services.Tabs.Changed.Fire()
    services.Sessions.RoutedChanged.Fire(remote)
    await flush()
    expect(calls).toHaveLength(0)
  })

  test("events and polling refresh only the routed conversation or open Home dialog", async () => {
    const { contributions, remote, other, host, calls, services, events, flush, tick } = setupWindow()
    host.current = remote.serverId
    contributions.command.run()
    await flush()
    calls.length = 0
    tick()
    await flush()
    expect(calls[0]?.[2]).toEqual({})
    services.Dialog.Close()
    calls.length = 0
    tick()
    await flush()
    expect(calls).toHaveLength(0)

    for (const session of [remote, other]) {
      host.routed = session
      services.Sessions.RoutedChanged.Fire(session)
      await flush()
    }
    calls.length = 0
    events.Fire({ serverId: "local" })
    await flush()
    expect(calls).toHaveLength(0)
    for (const refresh of [
      tick,
      () => events.Fire({ serverId: remote.serverId }),
      () => services.Server.Connected.Fire(true),
    ]) {
      refresh()
      await flush()
      expect(calls.filter((call) => call[1] === "status").map((call) => call[2])).toEqual([{ sessionID: other.id }])
      expect(calls.every((call) => call[3].server === remote.serverId && call[2].sessionID === other.id)).toBeTrue()
      calls.length = 0
    }
  })

  test("Inspect memory waits for a consistent session instead of opening Home or a different copy", async () => {
    const { contributions, local, remote, host, calls, services, flush } = setupWindow()
    const { command } = contributions
    host.current = null
    expect(command.enabled()).toBeFalse()
    command.run()
    host.current = local.serverId
    host.routed = remote
    expect(command.enabled()).toBeFalse()
    command.run()

    host.current = remote.serverId
    const routed = services.Sessions.Routed
    services.Sessions.Routed = () => null
    expect(command.enabled()).toBeFalse()
    command.run()
    await flush()
    expect(host.dialogOpen).toBeFalse()
    expect(calls).toHaveLength(0)

    services.Sessions.Routed = routed
    expect(command.enabled()).toBeTrue()
    command.run()
    await flush()
    expect(calls[0]?.[2]).toEqual({ sessionID: remote.id })
    expect(calls[0]?.[3].server).toBe(remote.serverId)
  })

  test("a late status response cannot start a library request on the previous server", async () => {
    const { remote, local, host, calls, services, flush } = setupWindow()
    host.current = remote.serverId
    host.routed = remote
    const rpc = services.Server.RpcAsync
    services.Server.RpcAsync = async (...args: any[]) => {
      const response = await rpc(...args)
      host.current = local.serverId
      host.routed = local
      return response
    }
    services.Sessions.RoutedChanged.Fire(remote)
    await flush()
    expect(calls.map((call) => call[1])).toEqual(["status"])
    expect(calls[0][3].server).toBe(remote.serverId)
  })

  test("queued writes from a previous conversation cannot run after switching tabs", async () => {
    const { contributions, remote, other, host, calls, services, view, flush } = setupWindow()
    host.current = remote.serverId
    host.routed = remote
    services.Sessions.RoutedChanged.Fire(remote)
    await flush()
    calls.length = 0
    const render = () => contributions.panel.render(view, { sessionId: remote.id })
    findControl(render(), "New note").onPress()
    findControl(render(), "Note").editor.SetText("Keep my unsaved draft")
    findControl(render(), "Save note").onPress()
    findControl(render(), "Learn from this conversation").onChange({ checked: false })
    host.routed = other
    await flush()
    expect(calls).toHaveLength(0)
    host.routed = remote
    expect(findControl(render(), "Note").editor.Text()).toBe("Keep my unsaved draft")
  })

  test("Home keeps remote drafts separate and ignores actions after closing", async () => {
    const { contributions, local, remote, host, calls, services, view, flush, deferred } = setupWindow()
    const render = () => contributions.dialog.render(view, {})
    host.current = remote.serverId
    // Desktop can have no composer directory on remote Home.
    services.Composer.Directory = () => ""
    contributions.command.run()
    await flush()
    expect(calls[0][2]).toEqual({})
    expect(calls[0][3]).toEqual({ server: remote.serverId, timeout: 5 })
    findControl(render(), "New note").onPress()
    findControl(render(), "Note").editor.SetText("Remote draft")
    const save = findControl(render(), "Save note").onPress

    host.current = local.serverId
    render()
    deferred.shift()!()
    await flush()
    expect(findControl(render(), "Note")).toBeUndefined()
    expect(calls.at(-1)?.[3].server).toBe(local.serverId)
    calls.length = 0
    save()
    await flush()
    host.current = remote.serverId
    expect(findControl(render(), "Note").editor.Text()).toBe("Remote draft")
    services.Dialog.Close()
    save()
    await flush()
    expect(calls).toHaveLength(0)
  })

  test("library cards stack label, title, and excerpt vertically", () => {
    const { renderLibrary } = loadModule("views.js", {}, { "@opencode/ui": uiMock })
    const item = {
      path: "extensions/ad_hoc/notes/one.md",
      kind: "note",
      title: "A memory with a long title",
      excerpt: "An excerpt that should wrap inside the card instead of overlapping its label.",
      date: "2026-12-17",
    }
    const model = {
      status: status({ sessionVersion: "v1" }),
      unavailable: false,
      refreshing: false,
      error: "",
      changed: signal(),
      searchEditor: editor(),
      noteEditor: editor(),
      library: {
        collection: "all",
        query: "",
        listing: { items: [item], next: null },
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
    const children = renderLibrary({ Handler: (fn: unknown) => fn }, model)
    const list = children.find((node: any) => node?.kind === "virtualList")
    expect(list).toBeDefined()
    const card = list.args[0].renderRow(0)
    expect(card.kind).toBe("col")
    expect(card.args[1].map((node: any) => node?.kind)).toEqual(["text", "text", "text"])
    expect(card.args[1][1].args[1].wrap).toBeTrue()
    expect(card.args[1][2].args[2].maxLines).toBe(2)
  })

  test("shipped sources are CommonJS with no Solid/JSX/ESM imports", () => {
    for (const name of fs.readdirSync(guiRoot).filter((name) => name.endsWith(".js"))) {
      const source = fs.readFileSync(path.join(guiRoot, name), "utf8")
      expect(() => new vm.Script(source, { filename: name })).not.toThrow()
      expect(source).not.toMatch(/^\s*(?:import|export)\s/m)
      expect(source).not.toContain("solid-js")
      expect(source).not.toContain("@opencode/plugin/gui")
    }
  })
})
