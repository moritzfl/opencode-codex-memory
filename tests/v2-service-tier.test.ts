import { describe, expect, it } from "bun:test"
import { applyConsolidationServiceTier } from "../src/v2/service-tier.js"

describe("consolidation service tier", () => {
  it("applies only to the memorization agent", () => {
    const event = { agent: "memorize", options: {} as Record<string, unknown> }
    applyConsolidationServiceTier(event, "priority")
    expect(event.options).toEqual({ serviceTier: "priority" })

    const other = { agent: "build", options: {} as Record<string, unknown> }
    applyConsolidationServiceTier(other, "priority")
    expect(other.options).toEqual({})
  })

  it("does nothing when the option is unset", () => {
    const event = { agent: "memorize", options: {} as Record<string, unknown> }
    applyConsolidationServiceTier(event, undefined)
    expect(event.options).toEqual({})
  })
})
