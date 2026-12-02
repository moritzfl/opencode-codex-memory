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
import { createSignal, For, getOwner, onCleanup, runWithOwner, Show, type JSX } from "solid-js"
import { MemoryStatusRpc } from "./status-rpc.js"
import {
  activityLabels,
  configRows,
  isMemoryRunning,
  statusRows,
  usageRows,
  watchMemoryStatus,
  type StatusRow,
} from "./panel-status.js"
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

type Action = Exclude<keyof typeof MemoryStatusRpc.methods, "status">

function MemoryPanel(props: { ctx: Context; watch: ReturnType<typeof watchStatus>; sessionID?: string }) {
  const { ctx, watch, sessionID } = props
  const ui = ctx.ui
  const owner = getOwner()
  const lifetime = new AbortController()
  const signal = AbortSignal.any([lifetime.signal, watch.signal])
  onCleanup(() => lifetime.abort())

  const [busy, setBusy] = createSignal<Action | null>(null)
  const disabled = () => watch.unavailable() || busy() !== null
  const running = () => {
    const status = watch.status()
    return !!status && isMemoryRunning(status)
  }

  async function apply(method: Action, input: Record<string, unknown>, success: string) {
    if (signal.aborted || disabled() || !watch.status()) return
    setBusy(method)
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
        if (!confirmed || signal.aborted || watch.unavailable() || running()) return
        input = { confirm: true }
      }
      const reply = (await watch.rpc[method](input, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
      })) as { ok?: boolean; status?: string; message?: string } | null
      if (signal.aborted) return
      if (method === "consolidateNow" ? reply?.status !== "started" : reply?.ok !== true) {
        throw new Error(reply?.message ?? "The server did not apply the request.")
      }
      ctx.toast.show({ title: success, variant: "success" })
      await watch.refresh()
    } catch (error) {
      if (signal.aborted) return
      ctx.toast.show({
        title: "Memory change failed",
        description: error instanceof Error ? error.message : String(error),
        variant: "error",
      })
      await watch.refresh()
    } finally {
      if (!signal.aborted) setBusy(null)
    }
  }

  return (
    <div class="oc-memory-panel" data-global={sessionID === undefined ? "" : undefined}>
      <header class="oc-memory-toolbar">
        <div role="status">
          {watch.unavailable()
            ? "Memory unavailable"
            : watch.status()
              ? activityLabels[watch.status()!.activity]
              : "Loading memory status…"}
        </div>
        <ui.IconButton
          icon="outline-rotate-clockwise"
          label="Refresh memory status"
          busy={watch.refreshing()}
          onClick={() => void watch.refresh()}
        />
      </header>

      <div class="oc-memory-body">
        <Show when={watch.unavailable()}>
          <p class="oc-memory-notice">{watch.status() ? "Showing last known status. " : ""}Refresh to reconnect.</p>
        </Show>
        <Show when={watch.status()}>
          {(status) => (
            <>
              <section aria-label="Memory controls">
                <h3>Controls</h3>
                <p>Memory is shared across projects. Global switches last until the server restarts.</p>
                <Control title="Use memories" description="Use the summary and memory lookup tools in conversations.">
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
                        value ? "Learning resumed." : "Learning paused.",
                      )
                    }
                  />
                </Control>
                <Show when={sessionID}>
                  <Control
                    title="Learn from this session"
                    description={
                      status().sessionMode === "polluted"
                        ? "Excluded after external context. Turning this on allows future learning."
                        : "Saved across restarts; applies when global learning is on."
                    }
                  >
                    <ui.Switch
                      hideLabel
                      label="Learn from this session"
                      checked={status().sessionMode !== "disabled" && status().sessionMode !== "polluted"}
                      disabled={disabled()}
                      onChange={(value) =>
                        void apply(
                          "setSessionMode",
                          { sessionID, mode: value ? "enabled" : "disabled" },
                          value ? "This session is eligible for learning." : "This session is excluded from learning.",
                        )
                      }
                    />
                  </Control>
                </Show>
                <Control
                  title="Consolidate now"
                  description={
                    running()
                      ? "Memory work is running. See Status for progress."
                      : status().generateMemories
                        ? "Process eligible sessions without waiting for the consolidation cooldown."
                        : "Turn on Learn from sessions first."
                  }
                >
                  <ui.Button
                    size="small"
                    disabled={disabled() || running() || !status().generateMemories || status().activity === "stopping"}
                    busy={busy() === "consolidateNow"}
                    onClick={() => void apply("consolidateNow", {}, "Background run requested.")}
                  >
                    Consolidate now
                  </ui.Button>
                </Control>
              </section>

              <section aria-label="Memory status">
                <h3>Status</h3>
                <Rows rows={statusRows(status(), watch.updatedAt(), { includeReadinessDiagnostic: false })} />
                <Show when={status().v2NotReadyReason}>
                  {(reason) => (
                    <details class="oc-memory-readiness">
                      <summary>V2 readiness details</summary>
                      <p>{reason()}</p>
                    </details>
                  )}
                </Show>
                <Show when={status().warnings.length > 0}>
                  <h4>Attention</h4>
                  <ul class="oc-memory-warnings">
                    <For each={status().warnings}>{(warning) => <li>{warning}</li>}</For>
                  </ul>
                </Show>
              </section>

              <details>
                <summary>Context usage</summary>
                <Rows rows={usageRows(status(), sessionID)} />
                <p>Token counts are estimates; prompt-cache savings depend on the provider.</p>
              </details>
              <details>
                <summary>Setup</summary>
                <Rows rows={configRows(status())} />
              </details>

              <section aria-label="Reset memory">
                <Control
                  title="Reset memory"
                  description={
                    running() ? "Wait for the current memory work to finish." : "Erase learned memories and notes."
                  }
                >
                  <ui.Button
                    size="small"
                    variant="danger"
                    disabled={disabled() || running() || status().activity === "stopping"}
                    busy={busy() === "resetMemory"}
                    onClick={() => void apply("resetMemory", {}, "Memory reset complete.")}
                  >
                    Reset memory
                  </ui.Button>
                </Control>
              </section>
            </>
          )}
        </Show>
      </div>
    </div>
  )
}

function GlobalPanel(props: { ctx: Context }) {
  return (
    <Show keyed when={props.ctx.client}>
      {(client) => <MemoryPanel ctx={props.ctx} watch={watchStatus(client)} />}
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
      ctx.dialogs.open(() => (
        <ctx.ui.Dialog title="Memory">
          <GlobalPanel ctx={ctx} />
        </ctx.ui.Dialog>
      ))
    }

    ctx.add(Style, css)
    ctx.add(Command, () => ({
      id: "status",
      title: "Inspect memory",
      description: "Memory status and controls",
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
        const detail = unavailable
          ? "Unavailable"
          : status
            ? `Recall ${status.useMemories ? "on" : "off"} · learn ${status.generateMemories ? "on" : "off"}`
            : "Loading…"
        return {
          label: `Memory · ${detail}`,
          title: `Inspect memory · ${detail}`,
          icon: "brain",
          tone: unavailable ? "danger" : status?.useMemories || status?.generateMemories ? "success" : undefined,
          run: open,
        }
      },
    })
  },
})
