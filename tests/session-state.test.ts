import { beforeEach, afterEach, describe, expect, it } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { closeDb, openSessionMetaDb } from "../src/db.js"
import {
  ensureSessionVersion,
  flushSessionState,
  hydrateSessionState,
  noteSessionState,
  resetSessionStateForTest,
  SESSION_METADATA_KEY,
  setSessionStateHost,
} from "../src/session-state.js"
import { resetPluginOptions } from "../src/options.js"

const TEST_ROOT = path.join(os.tmpdir(), `ocm-session-state-${process.pid}-${Date.now()}`)

beforeEach(() => {
  fs.mkdirSync(TEST_ROOT, { recursive: true })
  process.env.OPENCODE_CODEX_MEMORY_TEST_ROOT = TEST_ROOT
  closeDb()
  resetPluginOptions()
  resetSessionStateForTest()
})

afterEach(() => {
  resetSessionStateForTest()
  resetPluginOptions()
  delete process.env.OPENCODE_CODEX_MEMORY_TEST_ROOT
  closeDb()
  fs.rmSync(TEST_ROOT, { recursive: true, force: true })
})

describe("session metadata routing", () => {
  it("hydrates host metadata into the SQLite mirror", async () => {
    const writes: Array<{ sessionID: string; state: Record<string, unknown> }> = []
    setSessionStateHost({
      get: async () => ({ [SESSION_METADATA_KEY]: { version: "v2", mode: "disabled" } }),
      update: async (sessionID, state) => {
        writes.push({ sessionID, state })
      },
    })

    expect(await hydrateSessionState("ses_meta")).toEqual({ version: "v2", mode: "disabled" })
    expect(ensureSessionVersion("ses_meta")).toBe("v2")
    const row = openSessionMetaDb()
      .prepare("SELECT memory_mode AS mode FROM memory_session_meta WHERE session_id = ?")
      .get("ses_meta") as { mode: string }
    expect(row.mode).toBe("disabled")
    expect(writes).toEqual([])
  })

  it("migrates an existing SQLite row into host metadata", async () => {
    openSessionMetaDb()
      .prepare(
        "INSERT INTO memory_session_meta (session_id, memory_mode, polluted, updated_at) VALUES (?, 'disabled', 0, ?)",
      )
      .run("ses_old", Date.now())
    const writes: Record<string, unknown>[] = []
    setSessionStateHost({
      get: async () => null,
      update: async (_sessionID, state) => {
        writes.push(state)
      },
    })

    expect(await hydrateSessionState("ses_old")).toEqual({ mode: "disabled", polluted: false })
    await flushSessionState("ses_old")
    expect(writes).toEqual([{ mode: "disabled", polluted: false }])
  })

  it("writes host metadata on state changes and keeps other keys", async () => {
    const metadata = new Map<string, Record<string, unknown>>([
      ["ses_write", { other: "keep", [SESSION_METADATA_KEY]: { version: "v1" } }],
    ])
    setSessionStateHost({
      get: async (sessionID) => metadata.get(sessionID) ?? null,
      update: async (sessionID, state) => {
        const current = metadata.get(sessionID) ?? {}
        metadata.set(sessionID, { ...current, [SESSION_METADATA_KEY]: state })
      },
    })

    await hydrateSessionState("ses_write")
    noteSessionState("ses_write", { mode: "disabled", polluted: false })
    await flushSessionState("ses_write")
    expect(metadata.get("ses_write")).toEqual({
      other: "keep",
      [SESSION_METADATA_KEY]: { version: "v1", mode: "disabled", polluted: false },
    })
  })

  it("freezes the configured version when unsupported host metadata is absent", async () => {
    setSessionStateHost({
      get: async () => ({}),
      update: async () => {},
    })
    resetPluginOptions()
    const { applyPluginOptions } = require("../src/index.js")
    try {
      applyPluginOptions({ version: "v2" })
      expect(await hydrateSessionState("ses_new")).toBeNull()
      expect(ensureSessionVersion("ses_new")).toBe("v2")
    } finally {
      applyPluginOptions({})
    }
  })
})
