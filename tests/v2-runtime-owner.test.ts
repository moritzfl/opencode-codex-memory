import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import type { V2Setup } from "../src/v2/runtime-owner.js"

type OwnerModule = typeof import("../src/v2/runtime-owner.js")
type Cleanup = (() => void | Promise<void>) | void

let sequence = 0
async function loadOwner(): Promise<OwnerModule> {
  sequence++
  return (await import(`../src/v2/runtime-owner.js?generation=${sequence}`)) as OwnerModule
}

function context(directory: string) {
  return { location: { directory } } as any
}

async function resetOwner(): Promise<void> {
  const owner = await loadOwner()
  owner.resetV2RuntimeOwnerForTest()
}

beforeEach(resetOwner)
afterEach(resetOwner)

describe("process-wide V2 runtime owner", () => {
  it("delegates overlapping generations to one owner and retires after the last cleanup", async () => {
    const first = await loadOwner()
    const second = await loadOwner()
    const calls: string[] = []
    const firstSetup: V2Setup = async (ctx) => {
      calls.push(`setup:${ctx.location.directory}`)
      return () => {
        calls.push(`cleanup:${ctx.location.directory}`)
      }
    }
    const secondSetup: V2Setup = async () => {
      calls.push("wrong-generation")
    }

    const cleanupA = await first.setupRuntimeOwner(context("a"), firstSetup)
    const generation = first.runtimeOwnerStatusForTest().generation
    const cleanupB = await second.setupRuntimeOwner(context("b"), secondSetup)

    expect(calls).toEqual(["setup:a", "setup:b"])
    expect(second.runtimeOwnerStatusForTest()).toEqual({ generation, active: 2, retiring: false })
    await cleanupA?.()
    expect(second.runtimeOwnerStatusForTest().active).toBe(1)
    await cleanupB?.()
    expect(second.runtimeOwnerStatusForTest()).toEqual({ generation: null, active: 0, retiring: false })
    expect(calls).toEqual(["setup:a", "setup:b", "cleanup:a", "cleanup:b"])
  })

  it("waits for a blocked final drain before electing a new generation", async () => {
    const first = await loadOwner()
    const second = await loadOwner()
    let finishDrain!: () => void
    const drain = new Promise<void>((resolve) => {
      finishDrain = resolve
    })
    const cleanupA = await first.setupRuntimeOwner(context("a"), async () => () => drain)
    const generation = first.runtimeOwnerStatusForTest().generation
    const retiring = cleanupA?.()
    let secondCalls = 0
    const pending = second.setupRuntimeOwner(context("b"), async () => {
      secondCalls++
    })

    await Promise.resolve()
    expect(secondCalls).toBe(0)
    expect(second.runtimeOwnerStatusForTest().retiring).toBeTrue()
    finishDrain()
    await retiring
    await pending
    expect(secondCalls).toBe(1)
    expect(second.runtimeOwnerStatusForTest().generation).not.toBe(generation)
    expect(second.runtimeOwnerStatusForTest().active).toBe(1)
  })

  it("elects exactly one owner when several setups wake from a drain", async () => {
    const first = await loadOwner()
    const second = await loadOwner()
    const third = await loadOwner()
    let finishDrain!: () => void
    const drain = new Promise<void>((resolve) => {
      finishDrain = resolve
    })
    const cleanupA = await first.setupRuntimeOwner(context("a"), async () => () => drain)
    const retiring = cleanupA?.()
    const calls: string[] = []
    const setup =
      (name: string): V2Setup =>
      async (ctx) => {
        calls.push(`${name}:${ctx.location.directory}`)
        return () => {
          calls.push(`cleanup:${ctx.location.directory}`)
        }
      }
    const pendingB = second.setupRuntimeOwner(context("b"), setup("second"))
    const pendingC = third.setupRuntimeOwner(context("c"), setup("third"))
    finishDrain()
    const [cleanupB, cleanupC] = await Promise.all([retiring, pendingB, pendingC]).then(([, b, c]) => [b, c])

    const secondCalls = calls.filter((call) => call.startsWith("second:"))
    const thirdCalls = calls.filter((call) => call.startsWith("third:"))
    expect(secondCalls.length + thirdCalls.length).toBe(2)
    expect([secondCalls.length, thirdCalls.length].sort()).toEqual([0, 2])
    expect(second.runtimeOwnerStatusForTest().active).toBe(2)
    await cleanupB?.()
    await cleanupC?.()
  })

  it("releases ownership after setup failure and preserves a healthy owner after delegated failure", async () => {
    const first = await loadOwner()
    const second = await loadOwner()
    await expect(
      first.setupRuntimeOwner(context("bad"), async () => {
        throw new Error("boot failed")
      }),
    ).rejects.toThrow("boot failed")
    expect(first.runtimeOwnerStatusForTest().generation).toBeNull()

    const ownerSetup: V2Setup = async (ctx) => {
      if (ctx.location.directory === "bad-delegated") throw new Error("attach failed")
      return () => {}
    }
    const cleanupA = await first.setupRuntimeOwner(context("a"), ownerSetup)
    const generation = first.runtimeOwnerStatusForTest().generation
    await expect(first.setupRuntimeOwner(context("bad-delegated"), ownerSetup)).rejects.toThrow("attach failed")
    expect(first.runtimeOwnerStatusForTest()).toEqual({ generation, active: 1, retiring: false })

    let delegated = 0
    const cleanupB = await second.setupRuntimeOwner(context("b"), async () => {
      delegated++
    })
    expect(delegated).toBe(0)
    expect(second.runtimeOwnerStatusForTest()).toEqual({ generation, active: 2, retiring: false })
    await cleanupA?.()
    await cleanupB?.()
  })

  it("fails closed after cleanup failure and makes duplicate cleanup idempotent", async () => {
    const first = await loadOwner()
    const second = await loadOwner()
    let cleanups = 0
    const cleanupA = await first.setupRuntimeOwner(context("a"), async () => () => {
      cleanups++
      throw new Error("drain failed")
    })
    const generation = first.runtimeOwnerStatusForTest().generation
    const firstDrain = cleanupA?.()
    const secondDrain = cleanupA?.()
    expect(firstDrain).toBe(secondDrain)
    const pending = second.setupRuntimeOwner(context("b"), async () => {})
    const pendingAssertion = expect(pending).rejects.toThrow(/Fully restart OpenCode/)
    await expect(firstDrain).rejects.toThrow(/drain failed.*restart/)
    await pendingAssertion
    expect(cleanups).toBe(1)
    expect(second.runtimeOwnerStatusForTest()).toEqual({ generation, active: 0, retiring: true })
    await expect(second.setupRuntimeOwner(context("c"), async () => {})).rejects.toThrow(/Fully restart OpenCode/)
  })

  it("waits for every overlapping cleanup before electing a successor", async () => {
    const first = await loadOwner()
    const second = await loadOwner()
    const third = await loadOwner()
    let finishA!: () => void
    let finishB!: () => void
    const gateA = new Promise<void>((resolve) => {
      finishA = resolve
    })
    const gateB = new Promise<void>((resolve) => {
      finishB = resolve
    })
    const ownerSetup: V2Setup = async (ctx) => () => (ctx.location.directory === "a" ? gateA : gateB)
    const cleanupA = await first.setupRuntimeOwner(context("a"), ownerSetup)
    const cleanupB = await second.setupRuntimeOwner(context("b"), async () => {
      throw new Error("wrong generation")
    })
    const generation = first.runtimeOwnerStatusForTest().generation

    const drainingA = cleanupA?.()
    const drainingB = cleanupB?.()
    finishB()
    await drainingB
    expect(second.runtimeOwnerStatusForTest()).toEqual({ generation, active: 0, retiring: true })

    let successorCalls = 0
    const pending = third.setupRuntimeOwner(context("c"), async () => {
      successorCalls++
      return () => {}
    })
    await Promise.resolve()
    expect(successorCalls).toBe(0)
    finishA()
    await drainingA
    const cleanupC = await pending
    expect(successorCalls).toBe(1)
    expect(third.runtimeOwnerStatusForTest().generation).not.toBe(generation)
    await cleanupC?.()
  })

  it("does not clear the owner when setup failure overlaps an earlier cleanup", async () => {
    const first = await loadOwner()
    const second = await loadOwner()
    const third = await loadOwner()
    let finishCleanup!: () => void
    let failSetup!: (error: Error) => void
    const cleanupGate = new Promise<void>((resolve) => {
      finishCleanup = resolve
    })
    const setupGate = new Promise<void>((_, reject) => {
      failSetup = reject
    })
    const ownerSetup: V2Setup = async (ctx) => {
      if (ctx.location.directory === "b") {
        await setupGate
        return () => {}
      }
      return () => cleanupGate
    }
    const cleanupA = await first.setupRuntimeOwner(context("a"), ownerSetup)
    const generation = first.runtimeOwnerStatusForTest().generation
    const pendingB = second.setupRuntimeOwner(context("b"), async () => {
      throw new Error("wrong generation")
    })
    const pendingBResult = pendingB.then(
      () => null,
      (error: unknown) => error,
    )
    const drainingA = cleanupA?.()
    failSetup(new Error("setup failed"))
    const setupError = await pendingBResult
    expect(setupError).toBeInstanceOf(Error)
    expect((setupError as Error).message).toContain("setup failed")
    expect(second.runtimeOwnerStatusForTest()).toEqual({ generation, active: 0, retiring: true })

    let successorCalls = 0
    const pendingC = third.setupRuntimeOwner(context("c"), async () => {
      successorCalls++
      return () => {}
    })
    await Promise.resolve()
    expect(successorCalls).toBe(0)
    finishCleanup()
    await drainingA
    const cleanupC = await pendingC
    expect(successorCalls).toBe(1)
    expect(third.runtimeOwnerStatusForTest().generation).not.toBe(generation)
    await cleanupC?.()
  })

  it("fails closed when the delegation ABI changes", async () => {
    const owner = await loadOwner()
    owner.resetV2RuntimeOwnerForTest(999)
    await expect(owner.setupRuntimeOwner(context("a"), async () => {})).rejects.toThrow(/ABI changed.*restart/)
    expect(owner.runtimeOwnerStatusForTest().generation).toBeNull()
  })
})
