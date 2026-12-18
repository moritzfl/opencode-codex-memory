import { isRestartRequired, markRestartRequired } from "../restart-error.js"
import type { V2Context } from "./shim.js"

export type V2Setup = (ctx: V2Context) => Promise<(() => void | Promise<void>) | void>
type Cleanup = () => void | Promise<void>

type Owner = {
  generation: number
  setup: V2Setup
  active: number
  cleanups: number
  retiring?: Promise<Error | undefined>
  resolveRetiring?: (error: Error | undefined) => void
  failure?: Error
}

const RUNTIME_ABI = 1

type SharedOwner = {
  abi: number
  nextGeneration: number
  owner?: Owner
}

const GLOBAL_KEY = "__opencode_codex_memory_runtime_owner_v1__" as const
const globalState = globalThis as typeof globalThis & { [GLOBAL_KEY]?: SharedOwner }
const existing = globalState[GLOBAL_KEY]
const shared: SharedOwner = existing ?? { abi: RUNTIME_ABI, nextGeneration: 0 }
if (!existing) globalState[GLOBAL_KEY] = shared

function assertCompatible(): void {
  if (shared.abi !== RUNTIME_ABI) {
    throw new Error(
      "OpenCode Codex Memory runtime ABI changed during reload. Fully restart OpenCode before using this version.",
    )
  }
}

function drainFailure(cause: unknown): Error {
  const detail = cause instanceof Error ? cause.message : String(cause)
  return markRestartRequired(
    new Error(`Memory runtime drain failed: ${detail}. Fully restart OpenCode before using this version.`, { cause }),
  )
}

function finishRetirement(owner: Owner): void {
  if (owner.active !== 0 || owner.cleanups !== 0 || !owner.resolveRetiring) return
  const resolve = owner.resolveRetiring
  owner.resolveRetiring = undefined
  if (owner.failure) {
    // Keep the failed owner installed so every later setup fails closed.
    resolve(owner.failure)
    return
  }
  if (shared.owner === owner) shared.owner = undefined
  resolve(undefined)
}

function beginRetirement(owner: Owner): void {
  if (owner.active !== 0 || owner.retiring) return
  // Publish the barrier before invoking cleanup so concurrent setups wait for
  // every cleanup, not merely the cleanup that happened to finish last.
  owner.retiring = new Promise<Error | undefined>((resolve) => {
    owner.resolveRetiring = resolve
  })
  finishRetirement(owner)
}

/**
 * Run one setup implementation for every location in this process.
 *
 * OpenCode can evaluate a fresh plugin graph for another location or reload.
 * Delegating those setups to the current owner keeps all module-local pipeline,
 * option, DB, and lifecycle state in one generation. The owner changes only
 * after its last location and every overlapping cleanup have drained.
 */
export async function setupRuntimeOwner(ctx: V2Context, localSetup: V2Setup): Promise<Cleanup | void> {
  assertCompatible()
  for (;;) {
    const current = shared.owner
    if (current?.failure) throw current.failure
    if (current?.retiring) {
      const failure = await current.retiring
      if (failure) throw failure
      continue
    }

    const owner =
      current ??
      (shared.owner = {
        generation: ++shared.nextGeneration,
        setup: localSetup,
        active: 0,
        cleanups: 0,
      })
    owner.active++
    let cleanup: Cleanup | void
    try {
      cleanup = await owner.setup(ctx)
    } catch (error) {
      // setup() can reject after its own last-location drain fails. Latch that
      // failure before retirement so a fresh module graph cannot elect a successor.
      if (isRestartRequired(error)) owner.failure ??= error as Error
      owner.active--
      beginRetirement(owner)
      throw owner.failure ?? error
    }

    if (owner.failure) {
      // A different location failed while this setup was in flight. Do not
      // return a live handle into an owner that requires a full restart.
      try {
        await releaseOwner(owner, cleanup)
      } catch {}
      throw owner.failure
    }

    let draining: Promise<void> | undefined
    return () => {
      draining ??= releaseOwner(owner, cleanup)
      return draining
    }
  }
}

async function releaseOwner(owner: Owner, cleanup: Cleanup | void): Promise<void> {
  owner.active--
  owner.cleanups++
  beginRetirement(owner)
  let failure: Error | undefined
  try {
    await cleanup?.()
  } catch (cause) {
    failure = drainFailure(cause)
    owner.failure ??= failure
  } finally {
    owner.cleanups--
    finishRetirement(owner)
  }
  if (failure) throw failure
}

/** Inspect the process-wide owner in loader/e2e tests without exposing it as public RPC. */
export function runtimeOwnerStatusForTest(): { generation: number | null; active: number; retiring: boolean } {
  return {
    generation: shared.owner?.generation ?? null,
    active: shared.owner?.active ?? 0,
    retiring: shared.owner?.retiring !== undefined,
  }
}

/** Test-only reset. Call after all location cleanups have settled. */
export function resetV2RuntimeOwnerForTest(abi = RUNTIME_ABI): void {
  shared.owner = undefined
  shared.abi = abi
}
