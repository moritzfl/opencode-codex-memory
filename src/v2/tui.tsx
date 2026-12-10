import { Plugin } from "@opencode/plugin/tui"
import type { MouseEvent, ScrollBoxRenderable } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import { createMemo, createSignal, For, Index } from "solid-js"
import { MemoryStatusRpc, type MemoryRetryPhase } from "./status-rpc.js"
import { createPanelLibrary, inspectorTabs, panelTabs, type PanelTabName } from "./panel-library.js"
import { LibraryPane } from "./tui-library.js"
import {
  configRows,
  isMemoryRunning,
  learnsFromConversation,
  statusRows,
  usageRows,
  watchMemoryStatus,
  type StatusRow,
} from "./panel-status.js"
import {
  memoryMessages,
  memoryHelp,
  memoryHelpURL,
  noticeDetail,
  extractionRetryUnavailable,
  retryActionLabel,
  retryAllLabel,
  retryResultLabel,
  retryResultText,
} from "./panel-messages.js"

export type TuiContext = Parameters<Parameters<typeof Plugin.define>[0]["setup"]>[0]
export type TuiColors = ReturnType<typeof colors>
type RpcClient = ReturnType<TuiContext["client"]["rpc"]>

function registerSlot(context: TuiContext, name: string, render: (input: any) => unknown): () => void {
  const slot = context.ui.slot as unknown as (options: { append: string; render: (input: any) => unknown }) => unknown
  const dispose = slot({ append: name, render })
  return typeof dispose === "function" ? (dispose as () => void) : () => {}
}

/**
 * V2 renamed default/subdued tokens to base/muted. Only return color leaves:
 * passing a token group to OpenTUI silently loses colors and contrast.
 */
function themeColor(theme: unknown, ...paths: readonly (readonly string[])[]): any {
  for (const path of paths) {
    let cursor: unknown = theme
    for (const key of path) {
      if (cursor === null || typeof cursor !== "object") {
        cursor = undefined
        break
      }
      cursor = (cursor as Record<string, unknown>)[key]
    }
    if (cursor !== null && typeof cursor === "object") {
      const token = cursor as Record<string, unknown>
      cursor = token.base ?? token.default ?? cursor
    }
    if (typeof cursor === "string" || (cursor !== null && typeof cursor === "object" && "r" in cursor)) return cursor
  }
  return undefined
}

function colors(context: TuiContext) {
  return {
    get text() {
      return themeColor(context.theme, ["text", "base"], ["text", "default"], ["text"])
    },
    get muted() {
      return themeColor(context.theme, ["text", "muted"], ["text", "subdued"], ["textMuted"])
    },
    get ok() {
      return themeColor(context.theme, ["text", "feedback", "success"], ["success"])
    },
    get warn() {
      return themeColor(context.theme, ["text", "feedback", "warning"], ["warning"])
    },
    get error() {
      return themeColor(context.theme, ["text", "feedback", "error"], ["error"])
    },
    get selectedText() {
      return themeColor(
        context.theme,
        ["text", "action", "primary", "focused"],
        ["text", "action", "primary", "$focused"],
        ["text", "action", "primary"],
      )
    },
    get selectedBg() {
      return themeColor(
        context.theme,
        ["background", "action", "primary", "focused"],
        ["background", "action", "primary", "$focused"],
      )
    },
  }
}

function watchStatus(rpc: RpcClient, context: TuiContext, sessionID?: string) {
  return watchMemoryStatus(
    (signal) =>
      rpc.status(sessionID ? { sessionID } : {}, {
        location: context.location ?? context.data.location.default(),
        signal,
      }),
    (listener) => rpc.events.on("changed", listener),
  )
}

const RETRY_KEYS = { extraction: "e", consolidation: "c" } as const
const RETRY_PHASES = Object.keys(RETRY_KEYS) as MemoryRetryPhase[]
type Action = "setOption" | "setSessionMode" | "consolidateNow" | "retryFailed" | "resetMemory"

type Control = {
  id: string
  title: string
  hint: string
  /** Toggle state; undefined for one-shot actions. */
  on?: boolean
  enabled: boolean
  run: () => void
}

/** /memory-inspect is a modal: navigation stays here until the host closes it. */
function MemoryDialog(context: TuiContext, sessionID?: string) {
  const rpc = context.client.rpc(MemoryStatusRpc)
  const { status, unavailable, refreshing, updatedAt, refresh, signal } = watchStatus(rpc, context, sessionID)
  const dimensions = useTerminalDimensions()
  const color = colors(context)
  const [chosenTab, setTab] = createSignal<PanelTabName>()
  const tabs = () => (status()?.libraryRevision !== undefined ? panelTabs : inspectorTabs)
  const tab = () => chosenTab() ?? tabs()[0]
  const [editingLibrary, setEditingLibrary] = createSignal(false)
  const library = createPanelLibrary(
    (method, input, signal) =>
      rpc[method](input, { location: context.location ?? context.data.location.default(), signal }),
    () => tab() === "Library" && !unavailable(),
    status,
    sessionID,
  )
  function refreshPanel() {
    void refresh()
    void library.refresh()
  }
  const [cursor, setCursor] = createSignal(0)
  const [notice, setNotice] = createSignal<{ message: string; tone: "ok" | "warn" | "error" } | null>(null)
  const [busy, setBusy] = createSignal<string | null>(null)
  // Reset is irreversible: the first activation arms it, the second runs it.
  const [armed, setArmed] = createSignal(false)
  let scroll: ScrollBoxRenderable | undefined
  const messages = createMemo(() => {
    const snapshot = status()
    return snapshot && !unavailable() ? memoryMessages(snapshot, updatedAt(), sessionID) : []
  })
  const headline = () => messages().find((message) => message.warning) ?? messages()[0]
  const retry = () => (unavailable() ? null : status()?.manualRetry)
  const retryResult = () => (retry()?.state === "running" ? null : retry())
  const retryDisabled = () => {
    const snapshot = status()
    return (
      busy() !== null ||
      !snapshot?.generateMemories ||
      snapshot.activity === "stopping" ||
      isMemoryRunning(snapshot, updatedAt())
    )
  }
  const canRetry = (phase: MemoryRetryPhase) =>
    !retryDisabled() &&
    (phase !== "extraction" || !extractionRetryUnavailable(status())) &&
    messages().some((message) => message.retryPhases?.includes(phase))
  const canRetryAll = () => canRetry("extraction") && !!retryAllLabel(status())
  const needsProvider = () => messages().some((message) => message.help === "providers")
  const affectedSession = () => messages().find((message) => message.affectedSessionID)?.affectedSessionID
  const diagnostics = createMemo(() => {
    const snapshot = status()
    return snapshot?.notices === undefined || unavailable()
      ? (snapshot?.warnings ?? []).map((text) => ({ text, historical: false }))
      : messages().flatMap((message) =>
          (message.details ?? [])
            .filter((entry) => entry.detail)
            .map((entry) => ({ text: noticeDetail(entry), historical: !!message.background })),
        )
  })

  const call = async (id: string, method: Action, input: Record<string, unknown>, done?: string) => {
    if (busy() || unavailable() || status()?.activity === "stopping") return
    setBusy(id)
    setNotice(null)
    const reportFailure = (description: string) => {
      const label = method === "retryFailed" ? "Couldn’t start retry" : "Failed"
      setNotice({ message: `${label}: ${description}`, tone: "error" })
    }
    try {
      const result = await rpc[method](input, {
        location: context.location ?? context.data.location.default(),
        signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
      })
      if (signal.aborted) return
      const reply = result as { ok?: boolean; status?: string; message?: string } | null
      if (method === "consolidateNow" ? reply?.status !== "started" : reply?.ok !== true) {
        reportFailure(reply?.message ?? "The server did not apply the request. Refresh and try again.")
      } else if (done) {
        setNotice({ message: done, tone: "ok" })
      }
      await refresh()
    } catch (error) {
      if (signal.aborted) return
      reportFailure(error instanceof Error ? error.message : String(error))
      // A timeout can happen after the server applied a change. Reconcile it.
      await refresh()
    } finally {
      if (!signal.aborted) setBusy(null)
    }
  }

  const startRetry = (phase: MemoryRetryPhase, all = false) => {
    if (all ? !canRetryAll() : !canRetry(phase)) return
    scroll?.scrollTo(0)
    void call("retry", "retryFailed", all ? { phase, all } : { phase })
  }
  const openProviders = () => {
    context.ui.dialog.clear()
    context.keymap.dispatch("provider.connect")
  }
  const openAffected = () => {
    const id = affectedSession()
    if (!id) return
    context.ui.dialog.clear()
    context.ui.router.navigate({ type: "session", sessionID: id })
  }

  const sessionLearning = () => !!status() && learnsFromConversation(status()!)
  const toggleSession = () => {
    if (!sessionID || !status()) return
    setArmed(false)
    const enabled = !sessionLearning()
    void call(
      "session",
      "setSessionMode",
      { sessionID, mode: enabled ? "enabled" : "disabled" },
      enabled ? "Conversation eligible when global learning is on." : "Conversation excluded from future learning.",
    )
  }

  const controls = (): Control[] => {
    const s = status()
    if (!s) return []
    const list: Control[] = [
      {
        id: "read",
        title: "Use memories",
        hint: "Use the summary and memory lookup tools in conversations.",
        on: s.useMemories,
        enabled: true,
        run: () =>
          void call(
            "read",
            "setOption",
            { key: "use_memories", value: !s.useMemories },
            s.useMemories ? "Memory recall turned off." : "Memory recall turned on.",
          ),
      },
      {
        id: "learn",
        title: "Learn from sessions",
        hint: "Learn from eligible idle conversations in the background.",
        on: s.generateMemories,
        enabled: true,
        run: () =>
          void call(
            "learn",
            "setOption",
            { key: "generate_memories", value: !s.generateMemories },
            s.generateMemories
              ? isMemoryRunning(s, updatedAt())
                ? "Pausing after current memory work."
                : "Learning paused."
              : "Learning resumed.",
          ),
      },
    ]
    const running = isMemoryRunning(s, updatedAt())
    const update = s.manualRetry?.action === "update" ? s.manualRetry : undefined
    list.push({
      id: "now",
      title: "Consolidate now",
      hint: update
        ? `${retryResultLabel(update)}: ${retryResultText(update)}`
        : running
          ? "Already running. Progress appears in Activity."
          : s.activity === "stopping"
            ? "The memory service is stopping."
            : s.generateMemories
              ? "Process eligible sessions now, bypassing the consolidation cooldown."
              : "Turn on Learn from sessions first.",
      enabled: s.generateMemories && !running && s.activity !== "stopping",
      run: () => void call("now", "consolidateNow", {}),
    })
    list.push({
      id: "reset",
      title: armed() ? "Reset memory — press again to confirm" : "Reset memory",
      hint: armed()
        ? "Erases all learned memories, notes, and history. This cannot be undone. Moving the selection cancels."
        : running
          ? "Wait for the running extraction or consolidation to finish."
          : "Erase all learned memories and notes for every project. Session preferences are kept.",
      enabled: !running,
      run: () => {
        if (!armed()) {
          setArmed(true)
          setNotice({ message: "Press Enter again to erase all memory.", tone: "warn" })
          return
        }
        setArmed(false)
        void call("reset", "resetMemory", { confirm: true }, "Memory reset complete.")
      },
    })
    return list
  }
  const canUpdate = () => !unavailable() && !retryDisabled()

  const activate = (i: number) => {
    if (busy() || unavailable()) return
    const c = controls()[i]
    if (!c) return
    const row = scroll?.content.findDescendantById(`memory-control-${c.id}`)
    if (row && scroll && (row.y < scroll.viewport.y || row.y >= scroll.viewport.y + scroll.viewport.height)) {
      // After paging or wheel scrolling, reveal the selection before acting.
      select(i)
      return
    }
    if (c.enabled) c.run()
    else setNotice({ message: c.hint, tone: "warn" })
  }
  const select = (i: number) => {
    if (i !== cursor()) setArmed(false)
    setCursor(i)
    const control = controls()[i]
    if (!control || !scroll) return
    const id = `memory-control-${control.id}`
    const row = scroll.content.findDescendantById(id)
    // OpenTUI's nearest-edge helper does not move an equal-height child, and
    // an oversized row must expose its title rather than only its description.
    if (row && row.height >= scroll.viewport.height) scroll.scrollBy(row.y - scroll.viewport.y)
    else scroll.scrollChildIntoView(id)
  }
  const move = (d: number) => {
    if (tab() === "Activity") {
      scroll?.scrollBy(d)
      return
    }
    const n = controls().length
    if (n === 0) return
    select((cursor() + d + n) % n)
  }
  const switchTab = (next: PanelTabName) => {
    setArmed(false)
    setTab(next)
    setCursor(0)
    scroll?.scrollTo(0)
  }
  const changeTab = (d: number) => {
    const names: readonly PanelTabName[] = tabs()
    switchTab(names[(names.indexOf(tab()) + d + names.length) % names.length]!)
  }
  const edge = (last: boolean) => {
    if (tab() === "Settings" && controls().length) select(last ? controls().length - 1 : 0)
    else scroll?.scrollTo(last ? scroll.scrollHeight : 0)
  }
  const click = (action: () => void) => (event: MouseEvent) => {
    if (event.button !== 0 || context.renderer.getSelection()?.getSelectedText()) return
    event.stopPropagation()
    action()
  }

  const retryShortcuts = () =>
    RETRY_PHASES.filter(canRetry)
      .map((phase) => `${RETRY_KEYS[phase]} ${retryActionLabel(phase, status()).toLowerCase()}`)
      .concat(canRetryAll() ? ["a retry all"] : [])
      .join(" · ")

  // The SDK defaults to "base"; the host pushes "modal" while a dialog is open.
  // Component ownership removes this layer on close, so keys never leak into the prompt.
  context.keymap.layer(() => ({
    mode: "modal",
    enabled: () => !editingLibrary(),
    commands: [
      ...["left", "shift+tab"].map((bind) => ({ title: "Previous memory tab", bind, run: () => changeTab(-1) })),
      ...["right", "tab"].map((bind) => ({ title: "Next memory tab", bind, run: () => changeTab(1) })),
      {
        title: "Learn from this conversation",
        bind: "l",
        enabled: () => !!sessionID && !!status(),
        run: toggleSession,
      },
      {
        title: "Consolidate now",
        bind: "u",
        enabled: () => tab() === "Activity" && canUpdate(),
        run: () => void call("now", "consolidateNow", {}),
      },
      { title: "Move up", bind: "up", enabled: () => tab() !== "Library", run: () => move(-1) },
      { title: "Move down", bind: "down", enabled: () => tab() !== "Library", run: () => move(1) },
      { title: "First item", bind: "home", enabled: () => tab() !== "Library", run: () => edge(false) },
      { title: "Last item", bind: "end", enabled: () => tab() !== "Library", run: () => edge(true) },
      {
        title: "Scroll up",
        bind: "pageup",
        enabled: () => tab() !== "Library",
        run: () => {
          scroll?.scrollBy(-1, "viewport")
        },
      },
      {
        title: "Scroll down",
        bind: "pagedown",
        enabled: () => tab() !== "Library",
        run: () => {
          scroll?.scrollBy(1, "viewport")
        },
      },
      {
        title: "Refresh memory status",
        bind: "r",
        run: refreshPanel,
      },
      ...RETRY_PHASES.map((phase) => ({
        title: retryActionLabel(phase, status()),
        bind: RETRY_KEYS[phase],
        enabled: () => tab() === "Activity" && canRetry(phase),
        run: () => startRetry(phase),
      })),
      {
        title: "Retry all eligible conversations",
        bind: "a",
        enabled: () => tab() === "Activity" && canRetryAll(),
        run: () => startRetry("extraction", true),
      },
      {
        title: memoryHelp.providers.label,
        bind: "p",
        enabled: () => tab() === "Activity" && needsProvider(),
        run: openProviders,
      },
      {
        title: "Open affected session",
        bind: "s",
        enabled: () => tab() === "Activity" && !!affectedSession(),
        run: openAffected,
      },
      ...["return", "space"].map((bind) => ({
        title: "Change selected control",
        bind,
        enabled: () => tab() === "Settings",
        run: () => activate(cursor()),
      })),
    ],
  }))

  const toneColor = (t: StatusRow["tone"]) =>
    t === "ok" ? color.ok : t === "warn" ? color.warn : t === "muted" ? color.muted : color.text

  const Rows = (props: { rows: StatusRow[] }) => (
    <For each={props.rows}>
      {(r) => (
        <box flexDirection={dimensions().width < 60 ? "column" : "row"} flexShrink={0}>
          <text width={dimensions().width < 60 ? undefined : 21} flexShrink={0} fg={color.muted}>
            {r.label}
          </text>
          <text flexGrow={1} flexShrink={1} fg={toneColor(r.tone)} wrapMode="word">
            {r.value}
          </text>
        </box>
      )}
    </For>
  )
  // Spacing lives on <box>: marginTop on <text> overdraws the neighbours.
  const Section = (props: { title: string }) => (
    <box marginTop={1} flexShrink={0}>
      <text fg={color.muted}>
        <b>{props.title.toUpperCase()}</b>
      </text>
    </box>
  )
  const Note = (props: { fg: unknown; children: string }) => (
    <box marginTop={1} flexShrink={0}>
      <text fg={props.fg as any} wrapMode="word">
        {props.children}
      </text>
    </box>
  )

  return (
    <box
      flexDirection="column"
      paddingLeft={1}
      paddingRight={1}
      paddingBottom={1}
      height={Math.min(tab() === "Settings" ? (sessionID ? 25 : 22) : 36, Math.max(8, dimensions().height - 2))}
    >
      <box flexDirection="row" justifyContent="space-between" flexShrink={0}>
        <text fg={color.text}>
          <b>Memory</b>
        </text>
        <box flexDirection="row" gap={2}>
          <text fg={color.muted} onMouseUp={click(refreshPanel)}>
            {refreshing() ? "Refreshing…" : "r refresh"}
          </text>
          <text fg={color.muted} onMouseUp={click(() => context.ui.dialog.clear())}>
            Esc close
          </text>
        </box>
      </box>
      {sessionID && status() ? (
        <text fg={color.text} flexShrink={0} wrapMode="word" onMouseUp={click(toggleSession)}>
          {`[l] Learn from this conversation: ${busy() === "session" ? "Saving…" : sessionLearning() ? "On" : "Off"}${!status()!.generateMemories ? " · globally paused" : status()!.sessionMode === "polluted" ? " · external context" : ""}`}
        </text>
      ) : (
        <box />
      )}
      <box flexDirection="row" gap={2} marginTop={1} flexShrink={0}>
        <For each={tabs()}>
          {(t) => (
            <box
              paddingLeft={1}
              paddingRight={1}
              backgroundColor={tab() === t ? color.selectedBg : undefined}
              onMouseUp={click(() => switchTab(t))}
            >
              <text fg={tab() === t ? color.selectedText : color.muted}>{tab() === t ? <b>{t}</b> : t}</text>
            </box>
          )}
        </For>
      </box>

      {unavailable() ? (
        <box marginTop={1} flexShrink={0}>
          <text fg={color.error} wrapMode="word">
            {status()
              ? "Offline: last known status. Press r to reconnect."
              : "Memory status unavailable. Press r to reconnect."}
          </text>
        </box>
      ) : (
        <box />
      )}

      {tab() === "Library" ? (
        <box flexDirection="column" flexGrow={1} flexShrink={1} minHeight={0}>
          <text
            fg={headline()?.warning ? color.warn : color.muted}
            wrapMode="word"
            flexShrink={0}
            onMouseUp={click(() => switchTab("Activity"))}
          >
            {`${headline()?.title ?? "Status unavailable"} · Activity →`}
          </text>
          <LibraryPane
            context={context}
            color={color}
            library={library}
            version={status()!.sessionVersion}
            offline={unavailable()}
            editing={setEditingLibrary}
            click={click}
          />
        </box>
      ) : (
        <scrollbox
          ref={(value) => {
            scroll = value
          }}
          flexGrow={1}
          flexShrink={1}
          minHeight={0}
          scrollX={false}
          onSizeChange={() =>
            queueMicrotask(() => {
              // Wait for resized row geometry before restoring keyboard focus.
              if (!signal.aborted && tab() === "Settings") select(cursor())
            })
          }
        >
          {status() === null ? (
            <Note fg={color.muted}>{refreshing() ? "Loading memory status…" : "No status received."}</Note>
          ) : tab() === "Activity" ? (
            <box flexDirection="column">
              {notice()?.tone === "error" ? <Note fg={color.error}>{notice()!.message}</Note> : <box />}
              {retryResult() ? (
                <Note fg={retryResult()!.state === "completed" ? color.ok : color.warn}>
                  {`${retryResultLabel(retryResult()!)}: ${retryResultText(retryResult()!)}`}
                </Note>
              ) : (
                <box />
              )}
              <Index each={messages()}>
                {(message) => (
                  <box marginTop={1} flexDirection="column" flexShrink={0}>
                    <text fg={message().warning ? color.warn : color.text} wrapMode="word">
                      <b>{message().title}</b>
                    </text>
                    <text fg={color.muted} wrapMode="word">
                      {message().description}
                    </text>
                    <For each={message().retryPhases}>
                      {(phase) => (
                        <text
                          fg={canRetry(phase) ? color.text : color.muted}
                          onMouseUp={click(() => startRetry(phase))}
                          wrapMode="word"
                        >
                          {canRetry(phase) ? `[${RETRY_KEYS[phase]}] ` : ""}
                          {retryActionLabel(phase, status())}
                          {canRetry(phase) ? "" : " (unavailable)"}
                        </text>
                      )}
                    </For>
                    {message().retryPhases?.includes("extraction") && retryAllLabel(status()) ? (
                      <text
                        fg={canRetryAll() ? color.text : color.muted}
                        onMouseUp={click(() => startRetry("extraction", true))}
                        wrapMode="word"
                      >
                        {canRetryAll() ? "[a] " : ""}
                        {retryAllLabel(status())}
                      </text>
                    ) : (
                      <box />
                    )}
                    {message().retryBlockedReason ? (
                      <text fg={color.muted} wrapMode="word">
                        {message().retryBlockedReason}
                      </text>
                    ) : (
                      <box />
                    )}
                    {message().help === "providers" ? (
                      <text fg={color.text} onMouseUp={click(openProviders)}>
                        [p] {memoryHelp.providers.label}
                      </text>
                    ) : message().help ? (
                      <text fg={color.text} wrapMode="word">
                        <a href={memoryHelpURL(message().help!)!}>{memoryHelp[message().help!].label}</a>
                      </text>
                    ) : (
                      <box />
                    )}
                    {message().affectedSessionID ? (
                      <text fg={color.text} onMouseUp={click(openAffected)}>
                        [s] Open affected session
                      </text>
                    ) : (
                      <box />
                    )}
                  </box>
                )}
              </Index>
              {canUpdate() ? (
                <text fg={color.text} onMouseUp={click(() => void call("now", "consolidateNow", {}))}>
                  [u] Consolidate now
                </text>
              ) : (
                <box />
              )}
              <Section title="Status" />
              <Rows rows={statusRows(status()!, updatedAt())} />
              {diagnostics().length > 0 ? (
                <box flexDirection="column" flexShrink={0}>
                  <Section title="Diagnostic details" />
                  <For each={diagnostics()}>
                    {({ text, historical }) => (
                      <text fg={historical ? color.muted : color.warn} wrapMode="word">
                        {historical ? text : `! ${text}`}
                      </text>
                    )}
                  </For>
                </box>
              ) : (
                <box />
              )}
              <Section title="Context usage" />
              <Rows rows={usageRows(status()!, sessionID)} />
              <Section title="Setup" />
              <Rows rows={configRows(status()!)} />
              <Note fg={color.muted}>
                Memory is global across projects. Token figures are chars/4 estimates; prompt-cache savings depend on
                the provider.
              </Note>
            </box>
          ) : (
            <box flexDirection="column" marginTop={1}>
              <For each={controls()}>
                {(c, i) => {
                  const selected = () => cursor() === i()
                  const disabled = () => !c.enabled || unavailable() || busy() !== null
                  const fg = () => (selected() ? color.selectedText : disabled() ? color.muted : color.text)
                  const state = () =>
                    busy() === c.id
                      ? c.id === "now"
                        ? "Starting…"
                        : c.id === "reset"
                          ? "Resetting…"
                          : "Saving…"
                      : c.id === "reset" && armed()
                        ? "Confirm"
                        : c.on === undefined
                          ? c.enabled
                            ? "Run"
                            : "Unavailable"
                          : c.on
                            ? "On"
                            : "Off"
                  return (
                    <box
                      id={`memory-control-${c.id}`}
                      flexDirection="column"
                      flexShrink={0}
                      paddingLeft={1}
                      paddingRight={1}
                      backgroundColor={selected() ? color.selectedBg : undefined}
                      onMouseUp={click(() => {
                        select(i())
                        activate(i())
                      })}
                    >
                      <box flexDirection="row" gap={1}>
                        <text fg={fg()} flexShrink={0}>
                          {selected() ? "›" : " "}
                        </text>
                        <text fg={fg()} flexGrow={1} flexShrink={1} wrapMode="word">
                          {selected() ? <b>{c.title}</b> : c.title}
                        </text>
                        <text
                          fg={selected() ? color.selectedText : c.on && !disabled() ? color.ok : color.muted}
                          flexShrink={0}
                        >
                          {state()}
                        </text>
                      </box>
                      <box paddingLeft={2}>
                        <text fg={selected() ? color.selectedText : color.muted} wrapMode="word">
                          {c.hint}
                        </text>
                      </box>
                    </box>
                  )
                }}
              </For>
              <Note fg={color.muted}>
                The first two toggles affect all projects until the server restarts. Set plugin options in
                opencode.json(c) to keep them.
              </Note>
            </box>
          )}
        </scrollbox>
      )}

      {!unavailable() && (busy() || notice()) ? (
        <box marginTop={1} flexShrink={0}>
          <text
            fg={
              busy()
                ? color.muted
                : notice()?.tone === "error"
                  ? color.error
                  : notice()?.tone === "warn"
                    ? color.warn
                    : color.ok
            }
            wrapMode="word"
          >
            {busy()
              ? busy() === "retry"
                ? "Starting retry…"
                : "Applying change…"
              : notice()?.tone === "error"
                ? tab() === "Activity"
                  ? "Change failed. Details above."
                  : "Change failed. See Activity for details."
                : notice()!.message}
          </text>
        </box>
      ) : tab() === "Settings" && retry() && retry()!.action !== "update" ? (
        <Note fg={color.muted}>
          {retry()!.state === "running"
            ? retry()!.action === "update"
              ? "Updating memory…"
              : `Retrying ${retry()!.phase}…`
            : `${retryResultLabel(retry()!)}: ${retry()!.state}. See Activity.`}
        </Note>
      ) : (
        <box />
      )}
      {tab() === "Library" ? (
        <box />
      ) : (
        <box flexDirection="column" marginTop={1} flexShrink={0}>
          {tab() === "Activity" && retryShortcuts() ? (
            <text fg={color.text} wrapMode="word">
              {retryShortcuts()}
            </text>
          ) : (
            <box />
          )}
          <text fg={color.muted}>←→/Tab tabs · ↑↓ {tab() === "Settings" ? "select" : "scroll"}</text>
          <text fg={color.muted}>{tab() === "Settings" ? "Enter/Space change" : "PgUp/PgDn page · Home/End ends"}</text>
        </box>
      )}
    </box>
  )
}

function StatusPanel(context: TuiContext, sessionID?: string) {
  const rpc = context.client.rpc(MemoryStatusRpc)
  const { status, unavailable, updatedAt } = watchStatus(rpc, context, sessionID)
  const palette = colors(context)

  // Distinguish recall and learning: either can be enabled without the other.
  const title = () => {
    if (unavailable()) return "Unavailable"
    const s = status()
    if (!s) return "Loading…"
    const learning = !s.generateMemories
      ? isMemoryRunning(s, updatedAt())
        ? "pausing"
        : "off"
      : s.sessionMode === "disabled" || s.sessionMode === "polluted"
        ? "off here"
        : "on"
    return `Recall ${s.useMemories ? "on" : "off"} · learn ${learning}`
  }
  const color = () => {
    if (unavailable()) return palette.error
    if (status()?.useMemories || status()?.generateMemories) return palette.ok
    return palette.muted
  }

  // Status only; details live in /memory-inspect. No <Show>: its empty
  // placeholder is a bare text node under <box>, which the renderer rejects.
  return (
    <box flexDirection="column">
      <text fg={palette.text}>Memory</text>
      <text fg={color()}>● {title()}</text>
      <text fg={palette.muted}>{"  /memory-inspect"}</text>
    </box>
  )
}

function KeymapLayer(context: TuiContext) {
  // keymap.layer must be invoked from a Solid component scope: its cleanup is
  // owned by this component and released automatically on unmount.
  context.keymap.layer(() => ({
    mode: "global",
    commands: [
      {
        id: "opencode-codex-memory.status",
        title: "Inspect memory",
        description: "Browse saved memory, read session recaps and manage learning",
        group: "Memory",
        palette: true,
        slash: { name: "memory-inspect" },
        run: () => {
          const route = context.ui.router.current()
          const sessionID = route.type === "session" ? route.sessionID : undefined
          context.ui.dialog.show(() => MemoryDialog(context, sessionID))
          context.ui.dialog.set({ size: "large", centered: true })
        },
      },
    ],
  }))
  return null
}

export default Plugin.define({
  id: "opencode-codex-memory.tui",
  setup(context) {
    // setup() itself must stay free of Solid-scoped APIs: only slot claims
    // here, everything reactive lives in the slot components above.
    const offSidebar = registerSlot(context, "sidebar.content", (input: { sessionID?: string } | undefined) =>
      StatusPanel(context, input?.sessionID),
    )
    const offApp = registerSlot(context, "app", () => KeymapLayer(context))
    return () => {
      offSidebar()
      offApp()
    }
  },
})
