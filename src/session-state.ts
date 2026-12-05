import { openSessionMetaDb } from "./db.js"
import { pluginOptions, type MemoryVersion } from "./options.js"

/**
 * OpenCode 2 stores plugin-owned session annotations in the host session
 * metadata. Memory routing state lives there so it survives plugin reloads and
 * follows session forks; the SQLite rows remain a synchronous mirror for the
 * V1 host and for the phase-1/phase-2 code paths that cannot await.
 */
export const SESSION_METADATA_KEY = "ocm"

export type SessionMode = "enabled" | "disabled" | "polluted"

export interface SessionMemoryState {
  version?: MemoryVersion
  mode?: SessionMode
  polluted?: boolean
}

export interface SessionStateHost {
  /** Full host metadata object, or undefined when the session is gone. */
  get(sessionID: string): Promise<Record<string, unknown> | null | undefined>
  /** Replace the plugin's metadata key; other keys must be preserved. */
  update(sessionID: string, state: Record<string, unknown>): Promise<void>
}

let host: SessionStateHost | null = null
const cache = new Map<string, SessionMemoryState>()
const hydrated = new Set<string>()
const loading = new Map<string, Promise<SessionMemoryState | null>>()
const writes = new Map<string, Promise<void>>()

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

function readMirror(sessionID: string): SessionMemoryState | null {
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

function writeMirror(sessionID: string, state: SessionMemoryState, forceVersion = false): void {
  const db = openSessionMetaDb()
  if (state.version) {
    if (forceVersion) {
      db.prepare(
        `INSERT INTO memory_session_versions (session_id, version) VALUES (?, ?)
         ON CONFLICT(session_id) DO UPDATE SET version=excluded.version`,
      ).run(sessionID, state.version)
    } else {
      db.prepare("INSERT OR IGNORE INTO memory_session_versions (session_id, version) VALUES (?, ?)").run(
        sessionID,
        state.version,
      )
    }
  }
  if (state.mode !== undefined || state.polluted !== undefined) {
    const mode = state.mode ?? (state.polluted ? "polluted" : "enabled")
    const polluted = state.polluted ?? mode === "polluted"
    db.prepare(
      `INSERT INTO memory_session_meta (session_id, memory_mode, polluted, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET memory_mode=excluded.memory_mode,
         polluted=excluded.polluted, updated_at=excluded.updated_at`,
    ).run(sessionID, mode, polluted ? 1 : 0, Date.now())
  }
}

function queuedWrite(sessionID: string, state: SessionMemoryState): void {
  if (!host) return
  const previous = writes.get(sessionID) ?? Promise.resolve()
  const next = previous
    .catch(() => {})
    .then(() => host!.update(sessionID, { ...state }))
    .catch((error) => {
      console.warn(`[[REDACTED:known:962fa534124e]] session metadata write failed for ${sessionID}:`, error)
    })
  writes.set(sessionID, next)
  void next.finally(() => {
    if (writes.get(sessionID) === next) writes.delete(sessionID)
  })
}

function merge(primary: SessionMemoryState | null, fallback: SessionMemoryState | null): SessionMemoryState | null {
  if (!primary && !fallback) return null
  const merged = { ...(fallback ?? {}), ...(primary ?? {}) }
  if (merged.mode === "polluted") merged.polluted = true
  return merged
}

/** Install the host adapter on V2; null restores SQLite-only behavior. */
export function setSessionStateHost(next: SessionStateHost | null): void {
  host = next
  cache.clear()
  hydrated.clear()
  loading.clear()
  writes.clear()
}

/** Test seam. */
export function resetSessionStateForTest(): void {
  host = null
  cache.clear()
  hydrated.clear()
  loading.clear()
  writes.clear()
}

/**
 * Load host metadata once per session, then mirror it into SQLite. With no
 * host metadata, an existing SQLite row is migrated into host metadata.
 */
export function hydrateSessionState(sessionID: string | null | undefined): Promise<SessionMemoryState | null> {
  if (!sessionID) return Promise.resolve(null)
  const cached = cache.get(sessionID)
  if (hydrated.has(sessionID)) return Promise.resolve(cached ?? null)
  const pending = loading.get(sessionID)
  if (pending) return pending
  const task = (async () => {
    let hostState: SessionMemoryState | null = null
    let readHost = false
    if (host) {
      try {
        hostState = parseMetadata(await host.get(sessionID))
        readHost = true
      } catch (error) {
        console.warn(`[[REDACTED:known:962fa534124e]] session metadata read failed for ${sessionID}:`, error)
      }
    }
    const mirror = readMirror(sessionID)
    const state = merge(hostState, mirror)
    if (state) {
      cache.set(sessionID, state)
      writeMirror(sessionID, state, Boolean(hostState?.version))
      if (host && readHost && !hostState) queuedWrite(sessionID, state)
      else if (host && readHost && hostState) {
        const missing = !hostState.version || hostState.mode === undefined
        if (missing) queuedWrite(sessionID, state)
      }
    }
    hydrated.add(sessionID)
    return state
  })()
  loading.set(sessionID, task)
  return task.finally(() => {
    if (loading.get(sessionID) === task) loading.delete(sessionID)
  })
}

/** Synchronous cache/mirror read used by the existing pipeline. */
export function getSessionState(sessionID: string | null | undefined): SessionMemoryState | null {
  if (!sessionID) return null
  return cache.get(sessionID) ?? readMirror(sessionID)
}

/**
 * Freeze a session's memory version. On V2 the first sync call may precede
 * hydration; return the configured default without writing until the async
 * prompt/context paths have had a chance to load host metadata.
 */
export function ensureSessionVersion(sessionID: string | null | undefined): MemoryVersion {
  if (!sessionID) return pluginOptions.version
  const current = getSessionState(sessionID)
  if (current?.version) return current.version
  if (host && !hydrated.has(sessionID)) {
    void hydrateSessionState(sessionID)
    return pluginOptions.version
  }
  return noteSessionState(sessionID, { version: pluginOptions.version }).version ?? pluginOptions.version
}

/** Status rendering must not freeze a session before its first real use. */
export function peekSessionVersion(sessionID: string | null | undefined): MemoryVersion {
  return getSessionState(sessionID)?.version ?? pluginOptions.version
}

/** Update cache + SQLite immediately, then the host metadata asynchronously. */
export function noteSessionState(sessionID: string, patch: Partial<SessionMemoryState>): SessionMemoryState {
  const current = getSessionState(sessionID) ?? {}
  const next = { ...current, ...patch }
  if (next.mode === "polluted") next.polluted = true
  cache.set(sessionID, next)
  hydrated.add(sessionID)
  writeMirror(sessionID, next)
  queuedWrite(sessionID, next)
  return next
}

/** Await the latest host metadata write for a session. */
export async function flushSessionState(sessionID: string | null | undefined): Promise<void> {
  if (!sessionID) return
  await writes.get(sessionID)?.catch(() => {})
}
