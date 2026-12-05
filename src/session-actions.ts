import { existingMemoryStores, type MemoryStore } from "./store.js"
import { pluginOptions } from "./options.js"
import { runMemoryConsolidation } from "./pipeline.js"

export interface SessionMemoryStore {
  deleteSessionMemory(sessionId: string): boolean
}

/**
 * Mirrors codex delete_thread_memory: remove the extracted memory and its job,
 * then enqueue forgetting when phase 2 consumed that output.
 */
export function handleSessionDeleted(
  sessionId: string,
  store?: SessionMemoryStore,
  schedulePhase2: () => void = () => {
    if (pluginOptions.generate_memories) {
      void runMemoryConsolidation().catch((error) => {
        console.warn("[[REDACTED:known:962fa534124e]] delete-triggered consolidation failed:", error)
      })
    }
  },
): void {
  const stores: SessionMemoryStore[] = store ? [store] : existingMemoryStores()
  let changed = false
  for (const target of stores) changed = target.deleteSessionMemory(sessionId) || changed
  if (changed) schedulePhase2()
}

export type { MemoryStore }
