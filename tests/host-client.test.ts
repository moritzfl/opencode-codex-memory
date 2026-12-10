import { describe, expect, it } from "bun:test"
import {
  hostListSessionsGlobal,
  hostProviderList,
  hostSessionLiveness,
  hostVcsBranch,
  withHostTimeout,
} from "../src/host-client.js"

describe("withHostTimeout", () => {
  it("aborts the controller when the timeout wins", async () => {
    const controller = new AbortController()
    await expect(withHostTimeout(new Promise(() => {}), 20, "hung", controller)).rejects.toThrow(
      "hung timed out after 20ms",
    )
    expect(controller.signal.aborted).toBe(true)
  })

  it("does not surface a late rejection after the timeout wins", async () => {
    let rejectLate!: (err: Error) => void
    const pending = new Promise<void>((_, reject) => {
      rejectLate = reject
    })
    await expect(withHostTimeout(pending, 20, "late")).rejects.toThrow("timed out")
    let unhandled: unknown
    const onUnhandled = (err: unknown) => {
      unhandled = err
    }
    process.on("unhandledRejection", onUnhandled)
    rejectLate(new Error("late reject"))
    await new Promise((resolve) => setTimeout(resolve, 20))
    process.off("unhandledRejection", onUnhandled)
    expect(unhandled).toBeUndefined()
  })
})

describe("hostSessionLiveness", () => {
  it("treats 404 as gone and other outcomes as live or unknown", async () => {
    expect(
      await hostSessionLiveness(
        {
          session: { get: async () => ({ response: { status: 404 } }) },
        } as never,
        "ses_gone",
      ),
    ).toBe("gone")
    expect(
      await hostSessionLiveness(
        {
          session: { get: async () => ({ error: { name: "NotFoundError" } }) },
        } as never,
        "ses_gone_name",
      ),
    ).toBe("gone")
    expect(
      await hostSessionLiveness(
        {
          session: { get: async () => ({ data: { id: "ses_live" }, response: { status: 200 } }) },
        } as never,
        "ses_live",
      ),
    ).toBe("live")
    expect(
      await hostSessionLiveness(
        {
          session: { get: async () => ({ error: { status: 500 } }) },
        } as never,
        "ses_err",
      ),
    ).toBe("unknown")
    expect(await hostSessionLiveness({ session: {} } as never, "ses_none")).toBe("unknown")
  })
})

describe("hostListSessionsGlobal", () => {
  it("calls experimental.session with roots, limit, and empty directory", async () => {
    const seen: { url?: string; query?: unknown; signal?: AbortSignal } = {}
    const client = {
      _client: {
        get: async (opts: { url?: string; query?: unknown; signal?: AbortSignal }) => {
          seen.url = opts.url
          seen.query = opts.query
          seen.signal = opts.signal
          return { data: [] }
        },
      },
    }
    const controller = new AbortController()
    await hostListSessionsGlobal(client as never, { limit: 17, signal: controller.signal })
    expect(seen.url).toBe("/experimental/session")
    expect(seen.query).toEqual({ roots: true, limit: 17, directory: "" })
    expect(seen.signal).toBe(controller.signal)
  })

  it("passes optional global cursor and title search", async () => {
    let query: unknown
    const client = {
      _client: {
        get: async (opts: { query?: unknown }) => {
          query = opts.query
          return { data: [] }
        },
      },
    }
    await hostListSessionsGlobal(client as never, {
      limit: 50,
      cursor: 1234,
      search: "codex-memory-",
    })
    expect(query).toEqual({
      roots: true,
      limit: 50,
      directory: "",
      cursor: 1234,
      search: "codex-memory-",
    })
  })
})

describe("hostVcsBranch", () => {
  it("uses the current Git branch and leaves a detached HEAD unknown", async () => {
    const client = {
      vcs: {
        get: async ({ location }: { location: { directory: string } }) => ({
          data: {
            provider: "git",
            branch: location.directory === "/tmp" ? { current: "feature/x" } : { default: "main" },
          },
        }),
      },
    }
    expect(await hostVcsBranch(client as never, "/tmp")).toBe("feature/x")
    expect(await hostVcsBranch(client as never, "/repo")).toBeUndefined()
    expect(await hostVcsBranch(null, "/tmp")).toBeUndefined()
    expect(await hostVcsBranch({} as never, "/tmp")).toBeUndefined()
  })
})

describe("hostProviderList", () => {
  it("uses client.provider.list when present", async () => {
    const controller = new AbortController()
    const res = await hostProviderList(
      {
        provider: {
          list: async (opts?: { signal?: AbortSignal }) => {
            expect(opts?.signal).toBe(controller.signal)
            return { data: { all: [] } }
          },
        },
      } as never,
      { signal: controller.signal },
    )
    expect(res).toEqual({ data: { all: [] } })
  })

  it("falls back to GET /provider", async () => {
    let url: string | undefined
    const res = await hostProviderList({
      _client: {
        get: async (opts: { url?: string }) => {
          url = opts.url
          return { data: { all: [{ id: "xai" }] } }
        },
      },
    } as never)
    expect(url).toBe("/provider")
    expect(res).toEqual({ data: { all: [{ id: "xai" }] } })
  })
})
