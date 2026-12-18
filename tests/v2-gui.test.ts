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

  test("RPC unwraps json.output and routes locally with workspace directory", async () => {
    const calls: any[] = []
    const { createRpc, unwrapResponse } = loadModule("rpc.js")
    const rpc = createRpc({
      RpcAsync: async (...args: any[]) => {
        calls.push(args)
        return { ok: true, status: 200, json: { output: { ok: true } }, text: "" }
      },
    })
    await expect(rpc("status", { sessionID: "ses_1" }, 5, "/work/project")).resolves.toEqual({ ok: true })
    expect(calls[0]).toEqual([
      "opencode-codex-memory",
      "status",
      { sessionID: "ses_1" },
      { server: "local", timeout: 5, directory: "/work/project" },
    ])
    await rpc("status", {}, 5, () => "/home/project")
    expect(calls[1][3].directory).toBe("/home/project")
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
    const calls: { method: string; input: any; directory: unknown }[] = []
    const item = { path: "notes/one.md", kind: "note", title: "One", excerpt: "One", sessionID: "ses_source" }
    const rpc = async (method: string, input: any, _timeout: number, directory: unknown) => {
      calls.push({ method, input, directory })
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
    let confirm = false
    const services = {
      System: { Now: () => 1_000_000, CopyText: (text: string) => copied.push(text) },
      Toast: { Success: () => {}, Error: () => {} },
      Dialog: {
        ConfirmAsync: async (options: unknown) => {
          confirmations.push(options)
          return confirm
        },
        Close: () => {},
      },
      Tabs: { Open: (options: unknown) => opened.push(options) },
      Composer: { Active: () => false, Quotable: () => false, AttachQuote: () => {}, Directory: () => "/home" },
    }
    const { createModel } = loadModule("model.js", { task })
    const model = createModel(ctx, services, rpc, "ses_1", "/work/project")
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
    expect(opened).toEqual([{ server: "local", sessionId: "ses_source", focus: true }])

    model.newNote()
    model.noteEditor.SetText("  A new memory  ")
    model.saveNote()
    await flush()
    expect(calls.some((call) => call.method === "saveNote" && call.input.note === "A new memory")).toBeTrue()
    expect(model.library.selected).toEqual(item)

    model.resetMemory()
    await flush()
    expect(calls.some((call) => call.method === "resetMemory")).toBeFalse()
    confirm = true
    model.status = status({ pipelines: [] })
    model.resetMemory()
    await flush()
    expect(confirmations.length).toBe(2)
    expect(calls.some((call) => call.method === "resetMemory" && call.input.confirm === true)).toBeTrue()
  })

  test("window contributions are local-only and restored panels bootstrap", async () => {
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
    const local = { id: "ses_local", serverId: "local", directory: "/work/local" }
    const remote = { id: "ses_remote", serverId: "remote", directory: "/work/remote" }
    let routed: any = null
    const calls: any[] = []
    const services: Record<string, any> = {
      Server: {
        RpcAsync: async (...args: any[]) => {
          calls.push(args)
          const method = args[1]
          const output =
            method === "status" ? status() : method === "listMemory" ? { items: [], next: null } : { ok: true }
          return { ok: true, json: { output }, text: "" }
        },
        OnEvent: () => signal(),
        Connected: connected,
      },
      Sessions: {
        Get: (id: string, server?: string) => {
          const session = id === local.id ? local : id === remote.id ? remote : null
          return session && (!server || session.serverId === server) ? session : null
        },
        Routed: () => routed,
        RoutedChanged: routedChanged,
      },
      Layout: { OpenPanel: () => {}, PanelState: () => "closed" },
      Dialog: { Open: () => {}, Close: () => {}, IsOpen: () => true, ConfirmAsync: async () => false },
      Tabs: { Open: () => {} },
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
      AddDialog: (spec: unknown) => (contributions.dialog = spec),
    }
    const timers: unknown[] = []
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
    expect(contributions.command.slash.name).toBe("memory-inspect")
    expect(contributions.panel.enabled(local.id)).toBeTrue()
    expect(contributions.panel.enabled(remote.id)).toBeFalse()
    expect(contributions.panel.render({}, { sessionId: remote.id })).toBeNull()
    expect(contributions.pill.show({ sessionId: remote.id })).toBeNull()
    const launchers = (sessionID: string) =>
      [contributions.panel, contributions.menu]
        .filter((item) => item && item.launcher !== false)
        .filter((item) => item.enabled?.(sessionID) ?? item.when?.(sessionID) ?? true)
    expect(launchers(local.id).map((item) => item.title)).toEqual(["Memory"])
    expect(launchers(local.id)[0].description).toBe("Saved memory, learning activity, and recall controls")
    expect(launchers(remote.id)).toHaveLength(0)

    const view = {
      Memo: (_key: string, _version: unknown, build: () => unknown) => build(),
      Handler: (fn: unknown) => fn,
    }
    contributions.panel.render(view, { sessionId: local.id })
    expect(deferred.length).toBe(1)
    deferred.shift()!()
    while (tasks.length) await tasks.shift()
    expect(calls.some((call) => call[1] === "status" && call[3].directory === "/work/local")).toBeTrue()
    expect(() => contributions.panel.render(view, { sessionId: local.id })).not.toThrow()

    routed = null
    contributions.command.run()
    while (tasks.length) await tasks.shift()
    expect(calls.some((call) => call[1] === "status" && call[3].directory === "/home/project")).toBeTrue()
    expect(timers.length).toBe(1)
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
