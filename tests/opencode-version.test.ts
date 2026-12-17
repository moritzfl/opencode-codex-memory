import { describe, expect, test } from "bun:test"
import { parseVersion, versionGte } from "../scripts/lib/version.js"

describe("OpenCode version floors", () => {
  test("compares stable and beta versions numerically", () => {
    expect(parseVersion("2.6.0")?.core).toEqual([2, 6, 0])
    expect(parseVersion(" 2.6.0-beta-12 ")?.beta).toBe(12)
    expect(versionGte("2.6.0", "2.6.0-beta-12")).toBeTrue()
    expect(versionGte("2.6.0-beta-12", "2.6.0")).toBeFalse()
    expect(versionGte("2.6.0-beta-12", "2.6.0-beta-2")).toBeTrue()
    expect(versionGte("2.10.0", "2.6.9")).toBeTrue()
    expect(versionGte("2.6.0", "2.6.0")).toBeTrue()
  })

  test("rejects malformed versions instead of disabling a gate", () => {
    for (const value of ["", "2.6", "latest", "2.6.0.0", "2.6.0-beta", "v2.6.0", "2.6.0\njunk"]) {
      expect(parseVersion(value)).toBeNull()
    }
    expect(versionGte("2.6.1", "not-a-version")).toBeFalse()
  })
})
