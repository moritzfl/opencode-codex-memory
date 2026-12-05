import { pluginOptions, type MemoryVersion } from "./options.js"
import { withMemoryVersion } from "./memory-version.js"
import { ensureSessionVersion, peekSessionVersion } from "./session-state.js"

/** Freeze injection, retrieval, notes and citation accounting to one namespace.
 * Codex keeps this in thread extension state. OpenCode 2 persists it as host
 * session metadata (with the SQLite row as a sync mirror); the V1 host uses the
 * SQLite row directly.
 */
export function sessionMemoryVersion(sessionId?: string): MemoryVersion {
  if (!sessionId) return pluginOptions.version
  return ensureSessionVersion(sessionId)
}

export function withSessionMemoryVersion<T>(sessionId: string | undefined, run: () => T): T {
  return withMemoryVersion(sessionMemoryVersion(sessionId), run)
}

/** Status reporting must not freeze a session before its first real use. */
export function peekSessionMemoryVersion(sessionId?: string | null): MemoryVersion {
  if (!sessionId) return pluginOptions.version
  return peekSessionVersion(sessionId)
}
