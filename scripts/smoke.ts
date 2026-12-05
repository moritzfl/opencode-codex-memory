// Prepack smoke test for the OpenCode 2-only package.
//
//   1. Development flow — load the built entry, assert it exports the V2
//      plugin shape (id + setup, no server), load the TUI and templates.
//   2. Real-world install flow — `npm pack`, install into a throwaway
//      consumer, then load the installed package and exercise the V2 tools,
//      templates, TUI and desktop bundle without repo node_modules to hoist
//      into.
import fs from "fs"
import os from "os"
import path from "path"
import { runInNewContext } from "node:vm"
import { $ } from "bun"

function exit(code: number, tempDirs: string[]): never {
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      // best-effort
    }
  }
  process.exit(code)
}

function fail(msg: string, tempDirs: string[]): never {
  console.error(`smoke: FAIL — ${msg}`)
  exit(1, tempDirs)
}

async function run(command: string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
  const result = await $`${command}`.cwd(cwd).env(process.env).quiet().nothrow()
  return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() }
}

const root = path.resolve(import.meta.dirname, "..")
const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), "codex-memory-smoke-"))
const stage = fs.mkdtempSync(path.join(os.tmpdir(), "codex-memory-smoke-pack-"))
const tempDirs = [testRoot, stage]
process.env.OPENCODE_CODEX_MEMORY_TEST_ROOT = testRoot

fs.mkdirSync(path.join(testRoot, "memories"), { recursive: true })
fs.writeFileSync(path.join(testRoot, "memories", "memory_summary.md"), "v1\n\n- smoke memory [[ses_smoke]]\n")
fs.writeFileSync(path.join(testRoot, "memories", "MEMORY.md"), "# MEMORY.md\n\n- smoke memory\n")

async function main(): Promise<number> {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"))
  const entry = path.resolve(root, pkg.main)
  if (!fs.existsSync(entry)) fail(`main entry ${pkg.main} does not exist — run build first`, tempDirs)

  const mod = await import(entry)
  const plugin = mod.default
  if (typeof plugin?.setup !== "function") fail("default export is not an OpenCode 2 plugin ({ id, setup })", tempDirs)
  if (typeof plugin?.server === "function") fail("default export still contains the removed V1 server()", tempDirs)
  if (typeof plugin?.id !== "string") fail("default export has no plugin id", tempDirs)

  const tuiPath = pkg.exports?.["./tui"]?.import
  if (typeof tuiPath !== "string") fail("package.json missing exports['./tui'].import", tempDirs)
  const tuiEntry = path.resolve(root, tuiPath)
  if (!fs.existsSync(tuiEntry)) fail(`tui entry ${tuiPath} does not exist — run build first`, tempDirs)
  const tui = (await import(tuiEntry)).default
  if (typeof tui?.setup !== "function") fail("tui export missing setup()", tempDirs)
  if (typeof tui?.tui === "function" || typeof tui?.server === "function")
    fail("tui export still contains a V1 entrypoint", tempDirs)

  const source = await import(path.join(root, "dist", "src", "source.js"))
  const prompt = source.buildMemorySystemPrompt(true)
  if (typeof prompt !== "string" || !prompt.includes("smoke memory"))
    fail("memory system prompt not assembled — templates or test root missing", tempDirs)

  // --- Real-world install flow -------------------------------------------
  const packed = await run(
    ["npm", "pack", "--dry-run=false", "--ignore-scripts", "--json", "--pack-destination", stage],
    root,
  )
  if (packed.code !== 0) fail(`npm pack failed: ${packed.stderr.slice(-500)}`, tempDirs)
  const meta = JSON.parse(packed.stdout) as Array<{ filename?: string }>
  const tarball = path.join(stage, meta[0]?.filename ?? "")
  if (!meta[0]?.filename || !fs.existsSync(tarball)) fail("npm pack produced no tarball", tempDirs)

  const consumer = path.join(stage, "consumer")
  fs.mkdirSync(consumer, { recursive: true })
  fs.writeFileSync(
    path.join(consumer, "package.json"),
    JSON.stringify({ name: "smoke-consumer", private: true, type: "module" }, null, 2),
  )
  const install = await run(
    [
      "npm",
      "install",
      "--dry-run=false",
      "--ignore-scripts",
      "--no-save",
      "--install-strategy=nested",
      tarball,
      "@opencode/plugin@2.4.4",
    ],
    consumer,
  )
  if (install.code !== 0) fail(`npm install of packed artifact failed: ${install.stderr.slice(-1000)}`, tempDirs)

  const pluginDir = path.join(consumer, "node_modules", pkg.name)
  if (!fs.existsSync(pluginDir)) fail("installed package directory missing", tempDirs)

  const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, "package.json"), "utf8"))
  if (manifest.dependencies?.["@opencode-ai/plugin"])
    fail("packed artifact still depends on @opencode-ai/plugin", tempDirs)
  if (manifest.dependencies?.zod !== "4.1.8") fail("packed artifact missing its zod dependency", tempDirs)

  const guiEntry = manifest.exports?.["./gui-experimental"]
  if (typeof guiEntry !== "string" || !guiEntry.endsWith(".cjs")) fail("packed desktop entry missing", tempDirs)
  const guiModule = { exports: {} as { default?: { setup?: unknown } } }
  runInNewContext(fs.readFileSync(path.join(pluginDir, guiEntry), "utf8"), {
    exports: guiModule.exports,
    module: guiModule,
    require(id: string) {
      if (id === "@opencode/plugin/gui") return { Plugin: { define: (definition: unknown) => definition } }
      if (id === "solid-js/web") return { template: () => () => {}, delegateEvents: () => {} }
      if (id === "solid-js") return {}
      throw new Error(`unexpected desktop bundle dependency ${id}`)
    },
  })
  if (typeof guiModule.exports.default?.setup !== "function")
    fail("packed desktop GUI has no default setup()", tempDirs)

  const probe = `
    const { default: assert } = await import("node:assert/strict");
    assert.equal(process.env.OPENCODE_CODEX_MEMORY_TEST_ROOT, ${JSON.stringify(testRoot)});
    const report = { ok: true, errors: [] };
    try {
      const plugin = (await import(${JSON.stringify(pkg.name)})).default;
      assert.equal(typeof plugin.setup, "function");
      assert.equal(plugin.server, undefined);
      assert.equal((await import("./server.js")).default, plugin, "local server entry must match npm export");
      const source = await import("./dist/src/source.js");
      assert.ok(source.buildMemorySystemPrompt(true).includes("smoke memory"), "packed templates missing");
      const { buildV2Tools } = await import("./dist/src/v2/tools.js");
      const tools = buildV2Tools();
      assert.equal(tools.length, 7);
      assert.ok(tools.some((t) => t.name === "memory_retry"));
      for (const tool of tools) {
        assert.equal(tool.options.codemode, false);
        assert.equal(typeof tool.input.parse, "function");
      }
      for (const [name, args, expected] of [
        ["memory_read", { path: "memory_summary.md" }, "smoke memory"],
        ["memory_search", { queries: ["smoke memory"] }, "smoke memory"],
        ["memory_list", {}, "memory_summary.md"],
      ]) {
        const tool = tools.find((t) => t.name === name);
        const result = await tool.execute(tool.input.parse(args), { sessionID: "ses_packed_v2", messageID: "msg_smoke", agent: "build" });
        assert.ok(result.content.includes(expected), name + " returned unexpected content");
        assert.deepEqual(result, JSON.parse(JSON.stringify(result)), name + " returned non-JSON metadata");
      }
    } catch (e) { report.errors.push(String(e)); }
    report.ok = report.errors.length === 0;
    console.log(JSON.stringify(report));
  `
  const probed = await run([process.execPath, "-e", probe], pluginDir)
  if (probed.code !== 0) fail(`installed-artifact probe exited ${probed.code}: ${probed.stderr.slice(-1000)}`, tempDirs)
  const line = probed.stdout.trim().split("\n").filter(Boolean).pop() ?? ""
  let result: { ok?: boolean; errors?: string[] } = {}
  try {
    result = JSON.parse(line)
  } catch {
    fail(
      `installed-artifact probe produced no JSON (stdout: ${probed.stdout.slice(-500)}, stderr: ${probed.stderr.slice(-500)})`,
      tempDirs,
    )
  }
  if (result.ok !== true) fail(`installed artifact failed to load: ${(result.errors ?? []).join("; ")}`, tempDirs)

  console.log(`smoke: OK — V2 entry, TUI, templates, tools and desktop bundle load`)
  return 0
}

main().then(
  (code) => exit(code, tempDirs),
  (e) => fail(e instanceof Error ? e.message : String(e), tempDirs),
)
