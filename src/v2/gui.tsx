/** @jsxImportSource solid-js */
/// <reference types="vite/client" />
import {
  Command,
  ComposerPill,
  MenuItem,
  Panel,
  Plugin,
  Style,
  createKeyed,
  type Context,
  type MountedSession,
  type PanelTab,
} from "@opencode/plugin/gui"
import { createMemo, createSignal, For, getOwner, Index, onCleanup, runWithOwner, Show, type JSX } from "solid-js"
import { MemoryStatusRpc, type MemoryRetry, type MemoryRetryPhase } from "./status-rpc.js"
import { createPanelLibrary, inspectorTabs, panelTabs, type PanelTabName } from "./panel-library.js"
import { LibraryView } from "./gui-library.js"
import {
  configRows,
  diagnosticRows,
  elapsed,
  isMemoryRunning,
  learnsFromConversation,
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
  type MemoryMessage,
} from "./panel-messages.js"
import css from "./gui.css?inline"

function watchStatus(client: Context["client"], sessionID?: string) {
  const rpc = client.rpc(MemoryStatusRpc)
  // The desktop GUI is loaded from the default location. Memory lives on the
  // server as a whole; only the session ID scopes its mode and usage figures.
  // A newly opened project may not have registered its own RPC yet.
  return {
    rpc,
    ...watchMemoryStatus(
      (signal) => rpc.status(sessionID ? { sessionID } : {}, { signal }),
      (listener) => rpc.events.on("changed", listener),
    ),
  }
}

function Rows(props: { rows: StatusRow[] }) {
  return (
    <dl class="oc-memory-values">
      <For each={props.rows}>
        {(row) => (
          <div>
            <dt>{row.label}</dt>
            <dd data-tone={row.tone}>{row.value}</dd>
          </div>
        )}
      </For>
    </dl>
  )
}

function Control(props: { title: string; description: string; children: JSX.Element }) {
  return (
    <div class="oc-memory-control">
      <div>
        <strong>{props.title}</strong>
        <p>{props.description}</p>
      </div>
      {props.children}
    </div>
  )
}

function MessageBody(props: {
  ctx: Context
  message: MemoryMessage
  retryButton: (phase: MemoryRetryPhase) => JSX.Element
  onNavigate?: () => void
}) {
  const { ctx } = props
  const ui = ctx.ui
  const server = () => ctx.servers.list().find((id) => ctx.servers.get(id)?.builtin)
  const affectedSession = () => props.message.affectedSessionID
  const canOpenSession = () => !!(affectedSession() && server())
  const hasRetry = () => (props.message.retryPhases?.length ?? 0) > 0
  const details = () => props.message.details?.filter((entry) => entry.detail) ?? []
  const openAffected = () => (
    <ui.Button
      size="small"
      onClick={() => {
        const serverID = server()
        const id = affectedSession()
        if (!serverID || !id) return
        ctx.tabs.open({ server: serverID, id }, { focus: true })
        props.onNavigate?.()
      }}
    >
      Open affected session
    </ui.Button>
  )

  return (
    <>
      <p>{props.message.description}</p>
      <Show when={hasRetry() || props.message.help || canOpenSession()}>
        <div class="oc-memory-message-actions">
          <For each={props.message.retryPhases}>{(phase) => props.retryButton(phase)}</For>
          <Show when={props.message.help}>
            {(help) => (
              <ui.Button
                size="small"
                onClick={() => {
                  const url = memoryHelpURL(help())
                  if (url) ctx.system.openExternal(url)
                  else {
                    ctx.layout.settings("providers")
                    props.onNavigate?.()
                  }
                }}
              >
                {memoryHelp[help()].label}
              </ui.Button>
            )}
          </Show>
          <Show when={!hasRetry() && canOpenSession()}>{openAffected()}</Show>
        </div>
      </Show>
      <Show when={hasRetry()}>
        <p class="oc-memory-retry-hint" role="status">
          {props.message.retryBlockedReason}
        </p>
      </Show>
      <Show when={details().length > 0}>
        <details class="oc-memory-message-details">
          <summary>Diagnostic details</summary>
          <ul class="oc-memory-diagnostics">
            <For each={details()}>{(entry) => <li>{noticeDetail(entry)}</li>}</For>
          </ul>
          <Show when={hasRetry() && canOpenSession()}>
            <div class="oc-memory-message-actions">{openAffected()}</div>
          </Show>
        </details>
      </Show>
    </>
  )
}

type Action = "setOption" | "setSessionMode" | "consolidateNow" | "retryFailed" | "resetMemory"

function WorkResult(props: { retry: MemoryRetry }) {
  return (
    <p class="oc-memory-retry-result" role="status" data-retry-state={props.retry.state}>
      <strong>{retryResultLabel(props.retry)}:</strong> {retryResultText(props.retry)}
    </p>
  )
}

function MemoryPanel(props: {
  ctx: Context
  watch: ReturnType<typeof watchStatus>
  sessionID?: string
  onNavigate?: () => void
}) {
  const { ctx, watch, sessionID } = props
  const ui = ctx.ui
  const owner = getOwner()
  const lifetime = new AbortController()
  const signal = AbortSignal.any([lifetime.signal, watch.signal])
  onCleanup(() => lifetime.abort())

  const [busy, setBusy] = createSignal<Action | null>(null)
  const disabled = () => watch.unavailable() || busy() !== null || watch.status()?.activity === "stopping"
  const running = () => {
    const status = watch.status()
    return !!status && isMemoryRunning(status, watch.updatedAt())
  }
  const messages = createMemo(() => {
    const status = watch.status()
    if (watch.unavailable()) {
      return [
        {
          title: "Memory unavailable",
          description: `${status ? "Showing last known settings. " : ""}Refresh to reconnect. If this persists, check the OpenCode service.`,
          help: "service",
          warning: true,
        },
      ] satisfies MemoryMessage[]
    }
    return status ? memoryMessages(status, watch.updatedAt(), sessionID) : []
  })
  const primary = () => messages()[0]
  const headline = () => messages().find((message) => message.warning) ?? primary()
  const [chosenTab, setTab] = createSignal<PanelTabName>()
  const tabs = () => (watch.status()?.libraryRevision !== undefined ? panelTabs : inspectorTabs)
  const tab = () => chosenTab() ?? tabs()[0]
  const library = createPanelLibrary(
    (method, input, signal) => watch.rpc[method](input, { signal }),
    () => tab() === "Library" && !watch.unavailable(),
    watch.status,
    sessionID,
  )
  function refresh() {
    void watch.refresh()
    void library.refresh()
  }

  async function apply(method: Action, input: Record<string, unknown>, success?: string) {
    if (signal.aborted || disabled() || !watch.status()) return
    setBusy(method)
    const reportFailure = (description: string) =>
      ctx.toast.show({
        title: method === "retryFailed" ? "Couldn’t start memory retry" : "Memory change failed",
        description,
        variant: "error",
      })
    try {
      if (method === "resetMemory") {
        const confirmed = await runWithOwner(owner, () =>
          ctx.dialogs.confirm({
            title: "Reset memory?",
            description:
              "This permanently erases all learned memories and notes across projects and memory versions. Session learning preferences are kept.",
            confirm: "Reset memory",
            danger: true,
          }),
        )
        if (!confirmed || signal.aborted || watch.unavailable() || watch.status()?.activity === "stopping" || running())
          return
        input = { confirm: true }
      }
      const reply = (await watch.rpc[method](input, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
      })) as { ok?: boolean; status?: string; message?: string } | null
      if (signal.aborted) return
      if (method === "consolidateNow" ? reply?.status !== "started" : reply?.ok !== true) {
        reportFailure(reply?.message ?? "The server did not apply the request.")
      } else if (success) {
        ctx.toast.show({ title: success, variant: "success" })
      }
      await watch.refresh()
    } catch (error) {
      if (signal.aborted) return
      reportFailure(error instanceof Error ? error.message : String(error))
      await watch.refresh()
    } finally {
      if (!signal.aborted) setBusy(null)
    }
  }

  const retryButton = (phase: MemoryRetryPhase) => {
    const blocked = () =>
      disabled() ||
      running() ||
      !watch.status()?.generateMemories ||
      (phase === "extraction" && extractionRetryUnavailable(watch.status()))
    return (
      <>
        <ui.Button
          size="small"
          variant="contrast"
          disabled={blocked()}
          busy={busy() === "retryFailed"}
          onClick={() => void apply("retryFailed", { phase })}
        >
          {retryActionLabel(phase, watch.status())}
        </ui.Button>
        <Show when={phase === "extraction" && retryAllLabel(watch.status())}>
          {(label) => (
            <ui.Button
              size="small"
              disabled={blocked()}
              onClick={() => void apply("retryFailed", { phase, all: true })}
            >
              {label()}
            </ui.Button>
          )}
        </Show>
      </>
    )
  }
  const retryResult = () => {
    const retry = watch.status()?.manualRetry
    return !watch.unavailable() && retry?.state !== "running" ? retry : null
  }

  return (
    <div class="oc-memory-panel" data-global={sessionID === undefined ? "" : undefined}>
      <Show when={watch.status()}>
        {(status) => (
          <>
            <Show when={sessionID}>
              <div class="oc-memory-session">
                <ui.Switch
                  label="Learn from this conversation"
                  description={
                    !status().generateMemories
                      ? "Learning paused for all projects."
                      : status().sessionMode === "polluted"
                        ? "Excluded after external context."
                        : undefined
                  }
                  checked={learnsFromConversation(status())}
                  disabled={disabled()}
                  onChange={(value) =>
                    void apply(
                      "setSessionMode",
                      { sessionID, mode: value ? "enabled" : "disabled" },
                      value
                        ? "Conversation eligible when global learning is on."
                        : "Conversation excluded from future learning.",
                    )
                  }
                />
              </div>
            </Show>
            <nav class="oc-memory-tabs" aria-label="Memory views">
              <For each={tabs()}>
                {(name) => (
                  <button type="button" aria-current={tab() === name ? "page" : undefined} onClick={() => setTab(name)}>
                    {name}
                  </button>
                )}
              </For>
            </nav>
          </>
        )}
      </Show>
      <div class="oc-memory-body">
        <Show when={tab() === "Library" && watch.status()?.libraryRevision !== undefined}>
          <LibraryView
            ctx={ctx}
            library={library}
            version={watch.status()!.sessionVersion}
            sessionID={sessionID}
            offline={watch.unavailable()}
            onNavigate={props.onNavigate}
          />
        </Show>
        <Show when={(tab() === "Activity" || watch.unavailable()) && primary()}>
          {(message) => (
            <section class="oc-memory-overview" aria-label="Memory status">
              <h3>{message().title}</h3>
              <MessageBody ctx={ctx} message={message()} retryButton={retryButton} onNavigate={props.onNavigate} />
              <Show when={watch.unavailable()}>
                <ui.Button
                  size="small"
                  class="oc-memory-reconnect"
                  busy={watch.refreshing()}
                  onClick={() => void watch.refresh()}
                >
                  Try connection again
                </ui.Button>
              </Show>
              <Show when={retryResult()?.action !== "update" && retryResult()}>
                {(retry) => <WorkResult retry={retry()} />}
              </Show>
              <Show when={!watch.unavailable() && watch.status()?.lastSuccessAt != null}>
                <p class="oc-memory-last-update">
                  Last consolidated {elapsed(watch.status()!.lastSuccessAt!, watch.updatedAt())}
                </p>
              </Show>
              <Show when={messages().length > 1}>
                <details class="oc-memory-message-details">
                  <summary>
                    {messages()
                      .slice(1)
                      .every((other) => other.background)
                      ? "Retry queue"
                      : `More status messages (${messages().length - 1})`}
                  </summary>
                  <Index each={messages().slice(1)}>
                    {(other) => (
                      <div>
                        <h4>{other().title}</h4>
                        <MessageBody
                          ctx={ctx}
                          message={other()}
                          retryButton={retryButton}
                          onNavigate={props.onNavigate}
                        />
                      </div>
                    )}
                  </Index>
                </details>
              </Show>
            </section>
          )}
        </Show>
        <Show when={watch.status()}>
          {(status) => (
            <>
              <Show when={tab() === "Settings"}>
                <section aria-label="Memory controls">
                  <h3>All projects</h3>
                  <p>These switches apply until the server restarts.</p>
                  <Control title="Use memories" description="Use learned context and memory lookup in conversations.">
                    <ui.Switch
                      hideLabel
                      label="Use memories"
                      checked={status().useMemories}
                      disabled={disabled()}
                      onChange={(value) =>
                        void apply(
                          "setOption",
                          { key: "use_memories", value },
                          value ? "Memory recall turned on." : "Memory recall turned off.",
                        )
                      }
                    />
                  </Control>
                  <Control title="Learn from sessions" description="Learn from eligible idle conversations.">
                    <ui.Switch
                      hideLabel
                      label="Learn from sessions"
                      checked={status().generateMemories}
                      disabled={disabled()}
                      onChange={(value) =>
                        void apply(
                          "setOption",
                          { key: "generate_memories", value },
                          value
                            ? "Learning resumed."
                            : running()
                              ? "Pausing after current memory work."
                              : "Learning paused.",
                        )
                      }
                    />
                  </Control>
                </section>
              </Show>
              <Show when={tab() === "Activity"}>
                <div class="oc-memory-manual">
                  <ui.Button
                    size="small"
                    disabled={disabled() || running() || !status().generateMemories}
                    busy={busy() === "consolidateNow"}
                    onClick={() => void apply("consolidateNow", {})}
                  >
                    Consolidate now
                  </ui.Button>
                  <p>
                    {running()
                      ? "Available when current memory work finishes."
                      : status().generateMemories
                        ? "Skip the consolidation cooldown. Session eligibility and retry limits still apply."
                        : "Turn on Learn from sessions first."}
                  </p>
                  <Show when={retryResult()?.action === "update" && retryResult()}>
                    {(retry) => <WorkResult retry={retry()} />}
                  </Show>
                </div>
                <details class="oc-memory-disclosure">
                  <summary>Details</summary>
                  <h4>Memory versions</h4>
                  <Rows rows={diagnosticRows(status(), watch.updatedAt())} />
                  <Show when={status().notices === undefined && status().warnings.length > 0}>
                    <h4>Warnings</h4>
                    <ul class="oc-memory-diagnostics">
                      <For each={status().warnings}>{(warning) => <li>{warning}</li>}</For>
                    </ul>
                  </Show>
                  <h4>Context usage</h4>
                  <Rows rows={usageRows(status(), sessionID)} />
                  <p>Token counts are estimates; prompt-cache savings depend on the provider.</p>
                  <h4>Setup</h4>
                  <Rows rows={configRows(status())} />
                </details>
              </Show>
              <Show when={tab() === "Settings"}>
                <details class="oc-memory-disclosure">
                  <summary>Reset memory</summary>
                  <div class="oc-memory-manual">
                    <p>
                      {running()
                        ? "Wait for current memory work to finish."
                        : "Erase learned memories and notes across all projects."}
                    </p>
                    <ui.Button
                      size="small"
                      variant="danger"
                      disabled={disabled() || running()}
                      busy={busy() === "resetMemory"}
                      onClick={() => void apply("resetMemory", {}, "Memory reset complete.")}
                    >
                      Reset memory…
                    </ui.Button>
                  </div>
                </details>
              </Show>
            </>
          )}
        </Show>
      </div>
      <footer class="oc-memory-toolbar" data-warning={headline()?.warning ? "" : undefined}>
        <button
          type="button"
          class="oc-memory-heading"
          onClick={() => setTab("Activity")}
          aria-label={`View activity: ${headline()?.title ?? "Loading"}`}
        >
          <Show when={headline()?.warning}>
            <ui.Icon name="circle-exclamation" size="small" />
          </Show>
          <span role="status">{headline()?.title ?? "Loading memory status…"}</span>
          <span aria-hidden="true">›</span>
        </button>
        <ui.IconButton
          icon="outline-rotate-clockwise"
          label="Refresh memory status"
          busy={watch.refreshing()}
          onClick={refresh}
        />
      </footer>
    </div>
  )
}

function GlobalPanel(props: { ctx: Context; onNavigate: () => void }) {
  return (
    <Show keyed when={props.ctx.client}>
      {(client) => <MemoryPanel ctx={props.ctx} watch={watchStatus(client)} onNavigate={props.onNavigate} />}
    </Show>
  )
}

export default Plugin.define({
  setup(ctx) {
    const tab: PanelTab = { id: "memory", title: "Memory", closable: "compact" }
    const key = `${ctx.id}:${tab.id}`
    const [active, setActive] = createSignal<{ session: MountedSession; watch: ReturnType<typeof watchStatus> }>()
    const localSession = (session?: MountedSession) => session?.server.builtin && !session.pending

    // One local-session subscription for both the composer indicator and the panel.
    createKeyed(
      () => {
        const session = ctx.sessions.current()
        return session && localSession(session) ? { session, client: ctx.client } : undefined
      },
      ({ session, client }) => {
        setActive({ session, watch: watchStatus(client, session.id) })
        onCleanup(() => setActive(undefined))
      },
      { equals: (a, b) => a.session === b.session && a.client === b.client },
    )
    const matchingWatch = (session: MountedSession) => {
      const entry = active()
      if (entry?.session.key === session.key && entry.session.directory === session.directory) return entry.watch
    }
    const open = () => {
      const session = ctx.sessions.current()
      if (session) {
        if (localSession(session)) ctx.layout.open(key, session)
        return
      }
      ctx.dialogs.open((dialog) => (
        <ctx.ui.Dialog title="Memory">
          <GlobalPanel ctx={ctx} onNavigate={dialog.close} />
        </ctx.ui.Dialog>
      ))
    }

    ctx.add(Style, css)
    ctx.add(Command, () => ({
      id: "status",
      title: "Inspect memory",
      description: "Browse saved memory, read session recaps and manage learning",
      group: "Memory",
      slash: { name: "memory-inspect" },
      enabled: !ctx.sessions.current() || localSession(ctx.sessions.current()),
      run: open,
    }))
    ctx.add(Panel, {
      id: tab.id,
      region: "side",
      width: 408,
      get mobile(): Panel["mobile"] {
        if (localSession(ctx.sessions.current())) return { title: tab.title, order: 45, kind: "menu", icon: "brain" }
        return undefined
      },
      list: ({ session, open }) => (localSession(session) && open.includes(tab.id) ? [tab] : []),
      render: (props) => (
        <Show keyed when={matchingWatch(props.session)} fallback={<p class="oc-memory-notice">Loading memory…</p>}>
          {(watch) => <MemoryPanel ctx={ctx} watch={watch} sessionID={props.session.id} />}
        </Show>
      ),
    })
    ctx.add(MenuItem, (): MenuItem | undefined => {
      const session = ctx.sessions.current()
      if (!session || !localSession(session)) return
      return {
        id: "open",
        menu: "session.panel",
        title: "Memory",
        icon: "brain",
        keybind: `${ctx.id}.status`,
        opened: ctx.layout.state(key, session) !== "closed",
        run: open,
      }
    })
    ctx.add(ComposerPill, {
      id: "memory",
      show(input) {
        if (!localSession(input.session)) return
        const watch = matchingWatch(input.session)
        const status = watch?.status()
        const unavailable = watch?.unavailable()
        const working = !!(watch && status && isMemoryRunning(status, watch.updatedAt()))
        const pausing = working && !status?.generateMemories
        const retrying = status?.manualRetry?.state === "running"
        const warning = !!(
          watch &&
          status &&
          memoryMessages(status, watch.updatedAt()).some((message) => message.warning)
        )
        const detail = unavailable
          ? "Unavailable"
          : pausing
            ? "Pausing learning"
            : retrying
              ? status.manualRetry!.action === "update"
                ? "Updating memory…"
                : `Retrying ${status.manualRetry!.phase}…`
              : warning
                ? "Needs attention"
                : status
                  ? `Recall ${status.useMemories ? "on" : "off"} · learn ${!status.generateMemories ? "off" : status.sessionMode === "disabled" || status.sessionMode === "polluted" ? "off here" : "on"}`
                  : "Loading…"
        return {
          label: `Memory · ${detail}`,
          title: `Inspect memory · ${detail}`,
          icon: "brain",
          tone: unavailable
            ? "danger"
            : retrying || pausing
              ? undefined
              : warning
                ? "warning"
                : status?.useMemories || status?.generateMemories
                  ? "success"
                  : undefined,
          run: open,
        }
      },
    })
  },
})
