"use strict"

const plugin = require("@opencode/plugin")
const ui = require("@opencode/ui")
const { createRpc } = require("./rpc")
const { createModel } = require("./model")
const { pillDetail, pillTone } = require("./format")
const { renderPanel } = require("./views")

module.exports = plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server")
  const Servers = ctx.GetService("Servers")
  const Sessions = ctx.GetService("Sessions")
  const Layout = ctx.GetService("Layout")
  const Dialog = ctx.GetService("Dialog")
  const Tabs = ctx.GetService("Tabs")
  const Composer = ctx.GetService("Composer")
  const System = ctx.GetService("System")
  const Toast = ctx.GetService("Toast")
  const rpc = createRpc(Server)
  const services = { Dialog, Tabs, Composer, System, Toast, Servers, Sessions }
  const models = new Map()
  const pendingModels = new Set()

  function sessionTarget(sessionID) {
    const server = Servers.Current()
    if (!server || !sessionID) return null
    const session = Sessions.Get(sessionID, server)
    return session?.serverId === server ? session : null
  }

  function modelKey(server, sessionID) {
    return `${server}\n${sessionID ?? ""}`
  }

  function modelFor(server, sessionID) {
    if (!server) throw new Error("Memory requires a target server.")
    const key = modelKey(server, sessionID)
    let model = models.get(key)
    if (!model) {
      const directory = sessionID
        ? () => Sessions.Get(sessionID, server)?.directory
        : () => (Servers.Current() === server ? Composer.Directory() : undefined)
      const initial = directory()
      model = createModel(ctx, services, rpc, sessionID, () => directory() ?? initial, server)
      models.set(key, model)
    }
    return model
  }

  // Restored tabs and server switches can render before onFocus or open. Create
  // and refresh missing models outside the synchronous render callback.
  function restoredModel(server, sessionID) {
    const key = modelKey(server, sessionID)
    const existing = models.get(key)
    if (existing || pendingModels.has(key)) return existing
    pendingModels.add(key)
    task.defer(() => {
      pendingModels.delete(key)
      if (Servers.Current() !== server || (sessionID && !sessionTarget(sessionID))) return
      modelFor(server, sessionID).refresh()
      const contribution = sessionID ? panelContribution : dialogContribution
      contribution.Refresh()
    })
    return undefined
  }

  let lastRoute
  function refreshCurrent(onlyIfMoved = false) {
    const server = Servers.Current()
    // RoutedChanged can omit serverId. Read the full session from the host.
    const session = server ? Sessions.Routed() : null
    if (session && session.serverId !== server) return
    const route = JSON.stringify([server, session?.id, session?.directory])
    if (onlyIfMoved && route === lastRoute) return
    lastRoute = route
    if (!server) return
    if (session) modelFor(server, session.id).refresh()
    if (Dialog.IsOpen("memory-global")) models.get(modelKey(server, undefined))?.refresh()
  }

  function commandTarget() {
    const server = Servers.Current()
    if (!server) return null
    const tab = Tabs.List().find((tab) => tab.active)
    if (tab && tab.server !== server) return null
    const session = Sessions.Routed()
    if (session) return session.serverId === server ? session : null
    // A restored tab can be active before its session data arrives. Home uses
    // the default memory version, which may differ from that conversation's.
    if (tab?.sessionId) return null
    return { serverId: server, id: undefined }
  }

  function open(target) {
    if (!target) return
    modelFor(target.serverId, target.id).refresh()
    if (target.id) Layout.OpenPanel("memory", { sessionId: target.id })
    else Dialog.Open("memory-global")
  }

  ctx.AddCommand({
    id: "status",
    title: "Inspect memory",
    description: "Browse saved memory, read session recaps and manage learning",
    group: "Memory",
    slash: { name: "memory-inspect" },
    enabled: () => !!commandTarget(),
    run: () => open(commandTarget()),
  })

  const panelContribution = ctx.AddPanel({
    id: "memory",
    title: "Memory",
    description: "Saved memory, learning activity, and recall controls",
    icon: "brain",
    width: 408,
    mobile: { title: "Memory", order: 45, kind: "menu", icon: "brain" },
    enabled: (sessionID) => !!sessionTarget(sessionID),
    render: (view, props) => {
      const session = sessionTarget(props.sessionId)
      if (!session) return null
      return renderPanel(view, restoredModel(session.serverId, props.sessionId), props)
    },
    onFocus: (props) => {
      const session = sessionTarget(props.sessionId)
      if (session) modelFor(session.serverId, props.sessionId).refresh()
    },
  })

  ctx.AddComposerPill({
    id: "memory",
    show: (props) => {
      const session = sessionTarget(props.sessionId)
      if (!session) return null
      const model = models.get(modelKey(session.serverId, props.sessionId))
      const status = model?.status
      const unavailable = model?.unavailable ?? false
      const detail = model ? pillDetail(status, unavailable, model.updatedAt) : "Open to load"
      return {
        label: `Memory · ${detail}`,
        title: `Inspect memory · ${detail}`,
        icon: "brain",
        tone: pillTone(status, unavailable),
      }
    },
    run: (props) => open(sessionTarget(props.sessionId)),
  })

  const dialogContribution = ctx.AddDialog({
    id: "memory-global",
    title: "Memory",
    size: "large",
    render: (view, props) => {
      const server = Servers.Current()
      const model = server ? restoredModel(server, undefined) : undefined
      return model
        ? renderPanel(view, model, {
            ...props,
            placement: "side",
            active: Dialog.IsOpen("memory-global"),
          })
        : ui.text("Loading memory…", { pad: 16, color: "text-weak" })
    },
  })

  Server.OnEvent("rpc.opencode-codex-memory.changed").Connect((event) => {
    if (!event?.serverId || event.serverId === Servers.Current()) refreshCurrent()
  })
  Server.Connected.Connect(() => refreshCurrent())
  // RoutedChanged tracks only the session id and directory. Switching between
  // identical copies on different servers also changes the active tab.
  const routeChanged = () => refreshCurrent(true)
  Sessions.RoutedChanged.Connect(routeChanged)
  Tabs.Changed.Connect(routeChanged)
  refreshCurrent()
  const timer = setInterval(refreshCurrent, 30_000)
  ctx.Disposing.Connect(() => clearInterval(timer))
})
