/**
 * Live read-path check against the official opencode release.
 *
 * XDG-sandboxed: never touches the real opencode home.
 * Needs: opencode in PATH and `.env` live credentials (API key +
 * OpenAI-compatible base URL + model). Never reads the host OpenCode DB.
 *
 *   bun run live:read
 *   OPENCODE_LIVE_KEEP=1 bun run live:read   # leave sandbox on disk
 */
import {
  MARKER_LINE,
  createSandbox,
  createSession,
  log,
  opencodeVersion,
  requireAuth,
  requireModels,
  promptSession,
  startServe,
  type ServeHandle,
  writeSummary,
  whichOpencode,
} from "./lib/harness.js"

async function main() {
  const models = requireModels()
  const memoryVersion =
    process.argv.includes("--version") && process.argv[process.argv.indexOf("--version") + 1] === "v2"
      ? "v2"
      : process.env.OPENCODE_LIVE_MEMORY_VERSION === "v2"
        ? "v2"
        : "v1"
  const sandbox = createSandbox({
    keep: process.argv.includes("--keep"),
    model: models.model,
    smallModel: models.smallModel,
    memoryVersion,
  })
  let serve: ServeHandle | undefined
  try {
    requireAuth()
    writeSummary(sandbox, MARKER_LINE)
    const bin = whichOpencode()
    const version = opencodeVersion(bin)
    log("read", `bin ${bin} @ ${version}`)
    log("read", `sandbox ${sandbox.root}`)
    log("read", `plugin ${sandbox.pluginFileUrl}`)
    log("read", `model ${models.model}`)
    log("read", `memory version ${sandbox.memoryVersion} root ${sandbox.memories}`)

    serve = await startServe(sandbox, { bin })
    const sessionId = await createSession(serve, sandbox, "live-read")
    const reply = await promptSession(
      serve,
      sandbox,
      sessionId,
      "Repeat the entire canary line from your injected memory summary about the user's favorite pizza topping.",
    )

    if (!reply.includes(MARKER_LINE))
      throw new Error(`Memory canary missing from assistant reply: ${reply.slice(0, 500)}`)
    log("read", "OK — memory_summary injected and visible to the model")
  } finally {
    await serve?.stop()
    sandbox.cleanup()
  }
}

main().catch((e) => {
  console.error("live:read error:", e)
  process.exit(2)
})
