"use strict"

const plugin = require("@opencode/plugin")
const ui = require("@opencode/ui")
const { createRpc } = require("./rpc")
const { createModel } = require("./model")
const { pillDetail, pillTone } = require("./format")
const { renderPanel } = require("./views")

module.exports = plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server")
  const Sessions = ctx.GetService("Sessions")
  const Layout = ctx.GetService("Layout")
  const Dialog = ctx.GetService("Dialog")
  const Tabs = ctx.GetService("Tabs")
  const Composer = ctx.GetService("Composer")
  const System = ctx.GetService("System")
  const Toast = ctx.GetService("Toast")
  const rpc = createRpc(Server)
  const services = { Dialog, Tabs, Composer, System, Toast }
  const models = new Map()
  const pendingModels = new Set()
  let globalModel
  let panelContribution

  function localSession(sessionID) {
    if (!sessionID) return false
    const session = Sessions.Get(sessionID, "local")
    return session?.serverId === "local"
  }

  function modelFor(sessionID) {
    let model = models.get(sessionID)
    if (!model) {
      const directory = Sessions.Get(sessionID, "local")?.directory
      model = createModel(ctx, services, rpc, sessionID, () => Sessions.Get(sessionID, "local")?.directory ?? directory)
      models.set(sessionID, model)
    }
    return model
  }

  // Restored tabs can render before onFocus. Bootstrap outside the synchronous
  // render callback; the model's signal then schedules the real redraw.
  function restoredModel(sessionID) {
    const existing = models.get(sessionID)
    if (existing || !localSession(sessionID) || pendingModels.has(sessionID)) return existing
    pendingModels.add(sessionID)
    task.defer(() => {
      pendingModels.delete(sessionID)
      if (localSession(sessionID)) {
        modelFor(sessionID).refresh()
        panelContribution?.Refresh()
      }
    })
    return undefined
  }

  function refreshAll() {
    for (const model of models.values()) model.refresh()
    globalModel?.refresh()
  }

  function openSession(sessionID) {
    if (!localSession(sessionID)) return
    const model = modelFor(sessionID)
    model.refresh()
    Layout.OpenPanel("memory", { sessionId: sessionID })
  }

  function openGlobal() {
    if (!globalModel) globalModel = createModel(ctx, services, rpc, undefined, () => Composer.Directory())
    globalModel.refresh()
    Dialog.Open("memory-global")
  }

  function open() {
    const session = Sessions.Routed()
    if (session) openSession(session.id)
    else openGlobal()
  }

  ctx.AddCommand({
    id: "status",
    title: "Inspect memory",
    description: "Browse saved memory, read session recaps and manage learning",
    group: "Memory",
    slash: { name: "memory-inspect" },
    enabled: () => {
      const session = Sessions.Routed()
      return !session || session.serverId === "local"
    },
    run: open,
  })

  panelContribution = ctx.AddPanel({
    id: "memory",
    title: "Memory",
    description: "Saved memory, learning activity, and recall controls",
    icon: "brain",
    width: 408,
    mobile: { title: "Memory", order: 45, kind: "menu", icon: "brain" },
    enabled: (sessionID) => localSession(sessionID),
    render: (view, props) => {
      if (!localSession(props.sessionId)) return null
      return renderPanel(view, restoredModel(props.sessionId), props)
    },
    onFocus: (props) => {
      if (localSession(props.sessionId)) modelFor(props.sessionId).refresh()
    },
  })

  ctx.AddMenuItem({
    id: "open",
    menu: "session.panel",
    title: "Memory",
    icon: "brain",
    keybind: `${ctx.id}.status`,
    when: (sessionID) => localSession(sessionID),
    opened: (sessionID) => Layout.PanelState("memory", sessionID) !== "closed",
    run: (sessionID) => openSession(sessionID),
  })

  ctx.AddComposerPill({
    id: "memory",
    show: (props) => {
      if (!localSession(props.sessionId)) return null
      const model = models.get(props.sessionId)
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
    run: (props) => openSession(props.sessionId),
  })

  ctx.AddDialog({
    id: "memory-global",
    title: "Memory",
    size: "large",
    render: (view, props) =>
      globalModel
        ? renderPanel(view, globalModel, { ...props, placement: "side", active: Dialog.IsOpen("memory-global") })
        : ui.text("Loading memory…", { pad: 16, color: "text-weak" }),
  })

  Server.OnEvent("rpc.opencode-codex-memory.changed", { server: "local" }).Connect(refreshAll)
  Server.Connected.Connect(refreshAll)
  Sessions.RoutedChanged.Connect((session) => {
    if (session && localSession(session.id)) modelFor(session.id).refresh()
  })

  const routed = Sessions.Routed()
  if (routed && localSession(routed.id)) modelFor(routed.id).refresh()
  const timer = setInterval(refreshAll, 30_000)
  ctx.Disposing.Connect(() => clearInterval(timer))
})
