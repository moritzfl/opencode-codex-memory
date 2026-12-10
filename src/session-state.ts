import { openSessionMetaDb } from "./db.js"
import { withHostTimeout } from "./host-client.js"
import { pluginOptions, type MemoryVersion } from "./options.js"

/**
 * OpenCode 2 stores plugin-owned session annotations in the host session
 * metadata. Memory routing state lives there so it survives plugin reloads and
 * follows session forks; the SQLite rows remain a synchronous mirror for the
 * synchronous pipeline paths that cannot await.
 */
export const SESSION_METADATA_KEY = "ocm"

export type SessionMode = "enabled" | "disabled" | "polluted"

export type SessionMemoryState = {
  version?: MemoryVersion
  mode?: SessionMode
  polluted?: boolean
}

export interface SessionStateHost {
  get(sessionID: string): Promise<{ metadata?: Record<string, unknown> | null; forkedFrom?: string }>
  /** Replace the plugin's metadata key; other keys must be preserved. */
  update(sessionID: string, state: SessionMemoryState): Promise<void>
}

let host: SessionStateHost | null = null
const hydrated = new Set<string>()
const loading = new Map<string, Promise<SessionMemoryState | null>>()
const writes = new Map<string, Promise<void>>()
const METADATA_TIMEOUT_MS = 3_000

function isVersion(value: unknown): value is MemoryVersion {
  return value === "v1" || value === "v2"
}

function isMode(value: unknown): value is SessionMode {
  return value === "enabled" || value === "disabled" || value === "polluted"
}

function parseState(value: unknown): SessionMemoryState | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  const state: SessionMemoryState = {}
  if (isVersion(raw.version)) state.version = raw.version
  if (isMode(raw.mode)) state.mode = raw.mode
  if (typeof raw.polluted === "boolean") state.polluted = raw.polluted
  if (state.mode === "polluted") state.polluted = true
  if (state.polluted && state.mode === undefined) state.mode = "polluted"
  return Object.keys(state).length > 0 ? state : null
}

function parseMetadata(metadata: Record<string, unknown> | null | undefined): SessionMemoryState | null {
  return parseState(metadata?.[SESSION_METADATA_KEY])
}

function readState(sessionID: string): SessionMemoryState | null {
  const db = openSessionMetaDb()
  const version = db.prepare("SELECT version FROM memory_session_versions WHERE session_id = ?").get(sessionID) as {
    version: MemoryVersion
  } | null
  const meta = db
    .prepare("SELECT memory_mode AS mode, polluted FROM memory_session_meta WHERE session_id = ?")
    .get(sessionID) as { mode: SessionMode; polluted: number } | null
  if (!version && !meta) return null
  return {
    ...(version ? { version: version.version } : {}),
    ...(meta ? { mode: meta.mode, polluted: meta.polluted === 1 } : {}),
  }
}

function importState(sessionID: string, state: SessionMemoryState): void {
  const db = openSessionMetaDb()
  if (state.version) {
    db.prepare("INSERT OR IGNORE INTO memory_session_versions (session_id, version) VALUES (?, ?)").run(
      sessionID,
      state.version,
    )
  }
  if (state.mode !== undefined || state.polluted !== undefined) {
    const mode = state.mode ?? (state.polluted ? "polluted" : "enabled")
    const polluted = state.polluted ?? mode === "polluted"
    db.prepare(
      `INSERT OR IGNORE INTO memory_session_meta (session_id, memory_mode, polluted, updated_at)
       VALUES (?, ?, ?, ?)`,
    ).run(sessionID, mode, polluted ? 1 : 0, Math.floor(Date.now() / 1000))
  }
}

/** Persist the latest SQLite state after any earlier write for this session. */
export function syncSessionState(sessionID: string): void {
  if (!host) return
  const previous = writes.get(sessionID)
  const next = Promise.resolve(previous)
    .then(async () => {
      if (writes.get(sessionID) !== next || !host) return
      const state = readState(sessionID)
      if (state) await host.update(sessionID, { ...state })
    })
    .catch((error) => {
      // SQLite remains authoritative. Reconcile the host on the next visit.
      if (writes.get(sessionID) === next) hydrated.delete(sessionID)
      console.warn(`[opencode-codex-memory] session metadata write failed for ${sessionID}:`, error)
    })
    .finally(() => {
      if (writes.get(sessionID) === next) writes.delete(sessionID)
    })
  writes.set(sessionID, next)
}

/** Keep write ordering when the active OpenCode location changes. */
export function setSessionStateHost(next: SessionStateHost | null): void {
  host = next
  hydrated.clear()
  loading.clear()
  if (!next) writes.clear()
}

/** Test seam. */
export function resetSessionStateForTest(): void {
  setSessionStateHost(null)
}

/** Global lists include metadata. Import it without touching host session activity timestamps. */
export function importListedSessionState(sessionID: string, metadata: Record<string, unknown> | null): void {
  const state = parseMetadata(metadata)
  if (state) importState(sessionID, state)
}

/**
 * Import host routing for sessions without local rows, including forks.
 * Existing SQLite rows win: a delayed or failed host write must never roll
 * back a committed version stamp or learning exclusion.
 */
export function hydrateSessionState(
  sessionID: string | null | undefined,
  atFork = false,
): Promise<SessionMemoryState | null> {
  if (!sessionID) return Promise.resolve(null)
  const owner = host
  if (!owner || hydrated.has(sessionID)) return Promise.resolve(readState(sessionID))
  const pending = loading.get(sessionID)
  if (pending) return pending
  const task = withHostTimeout(owner.get(sessionID), METADATA_TIMEOUT_MS, "session metadata read")
    .then(({ metadata, forkedFrom }) => {
      if (loading.get(sessionID) !== task) {
        if (host && host !== owner) return hydrateSessionState(sessionID, atFork)
        throw new Error("Session metadata read is no longer active")
      }
      const hostState = parseMetadata(metadata)
      // The fork hook runs after the host copies metadata. Its snapshot may
      // predate a queued write or come from a parent with only legacy rows.
      const parentState = atFork && forkedFrom ? readState(forkedFrom) : null
      if (hostState || parentState) importState(sessionID, { ...hostState, ...parentState })
      const state = readState(sessionID)
      hydrated.add(sessionID)
      if (
        state &&
        (state.version !== hostState?.version ||
          state.mode !== hostState?.mode ||
          state.polluted !== hostState?.polluted)
      ) {
        syncSessionState(sessionID)
      }
      return state
    })
    .finally(() => {
      if (loading.get(sessionID) === task) loading.delete(sessionID)
    })
  loading.set(sessionID, task)
  return task
}

export function forgetSessionState(sessionID: string): void {
  hydrated.delete(sessionID)
  loading.delete(sessionID)
}

/**
 * Freeze a session's memory version after the host has had a chance to
 * provide an inherited stamp. Synchronous readers can still use the default.
 */
export function ensureSessionVersion(sessionID: string | null | undefined): MemoryVersion {
  if (!sessionID) return pluginOptions.version
  const current = readState(sessionID)
  if (current?.version) return current.version
  if (host && !hydrated.has(sessionID)) return pluginOptions.version
  importState(sessionID, { version: pluginOptions.version })
  syncSessionState(sessionID)
  return peekSessionVersion(sessionID)
}

/** Status rendering must not freeze a session before its first real use. */
export function peekSessionVersion(sessionID: string | null | undefined): MemoryVersion {
  return (sessionID && readState(sessionID)?.version) || pluginOptions.version
}

/** Bound the caller's wait; preserve write ordering even if the host stalls. */
export async function flushSessionState(sessionID: string | null | undefined): Promise<void> {
  const pending = sessionID ? writes.get(sessionID) : undefined
  if (pending) await withHostTimeout(pending, METADATA_TIMEOUT_MS, "session metadata write").catch(() => {})
}

export async function drainSessionStateWrites(): Promise<void> {
  await withHostTimeout(Promise.all(writes.values()), METADATA_TIMEOUT_MS, "session metadata writes").catch(() => {})
}
