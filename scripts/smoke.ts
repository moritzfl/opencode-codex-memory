// Prepack smoke test for the OpenCode 2-only package.
//
//   1. Development flow — load the built entry, assert it exports the V2
//      plugin shape (id + setup, no server), load the TUI and templates.
//   2. Real-world install flow — `npm pack`, install into a throwaway
//      consumer, then load the installed package and exercise the V2 tools,
//      templates, TUI and Psychoscript desktop GUI without repo node_modules to hoist
//      into.
import fs from "fs"
import os from "os"
import path from "path"
import { createContext, Script } from "node:vm"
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

function javaScriptFiles(directory: string): string[] {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(directory, entry.name)
    return entry.isDirectory() ? javaScriptFiles(file) : entry.name.endsWith(".js") ? [file] : []
  })
}

/** Validate the folder-based Psychoscript GUI without treating it as an npm ESM module. */
function validateGui(pluginDir: string, manifest: any): void {
  const exportPath = manifest.exports?.["./gui-experimental"]
  if (exportPath !== "./dist/gui/plugin.toml") throw new Error("GUI export must point at ./dist/gui/plugin.toml")
  const manifestPath = path.resolve(pluginDir, exportPath)
  if (!fs.existsSync(manifestPath)) throw new Error("packed GUI plugin.toml is missing")
  if (fs.existsSync(path.join(pluginDir, "dist", "gui-experimental.cjs"))) {
    throw new Error("legacy Electron GUI bundle is still shipped")
  }
  const toml = fs.readFileSync(manifestPath, "utf8")
  const field = (name: string) => toml.match(new RegExp(`^${name}\\s*=\\s*\"([^\"]+)\"`, "m"))?.[1]
  if (field("id") !== "opencode-codex-memory") throw new Error("GUI manifest id is incorrect")
  if (field("version") !== manifest.version) throw new Error("GUI manifest version differs from package.json")
  if (!field("contract")) throw new Error("GUI manifest contract is missing")
  const entry = field("entry") ?? "init.js"
  const guiDir = path.dirname(manifestPath)
  const entryPath = path.resolve(guiDir, entry)
  if (!entryPath.startsWith(`${guiDir}${path.sep}`) || !entry.endsWith(".js") || !fs.existsSync(entryPath)) {
    throw new Error("GUI manifest entry is missing or escapes its folder")
  }
  const capabilityMatch = toml.match(/^capabilities\s*=\s*\[([^\]]*)\]/m)
  const capabilities = [...(capabilityMatch?.[1] ?? "").matchAll(/\"([^\"]+)\"/g)].map((match) => match[1])
  if (JSON.stringify(capabilities) !== JSON.stringify(["server-write"])) {
    throw new Error(`GUI capabilities must be exactly ["server-write"], got ${JSON.stringify(capabilities)}`)
  }
  const files = javaScriptFiles(guiDir)
  if (!files.includes(entryPath)) throw new Error("GUI entry is not a CommonJS JavaScript file")
  for (const file of files) {
    const source = fs.readFileSync(file, "utf8")
    if (
      /^\s*(?:import|export)\s/m.test(source) ||
      source.includes("solid-js") ||
      source.includes("@opencode/plugin/gui")
    ) {
      throw new Error(`GUI source is not plain CommonJS: ${path.relative(guiDir, file)}`)
    }
    new Script(source, { filename: file })
  }

  const cache = new Map<string, any>()
  const load = (file: string): any => {
    const resolved = path.resolve(file)
    if (cache.has(resolved)) return cache.get(resolved).exports
    const module = { exports: {} as any }
    cache.set(resolved, module)
    const localRequire = (id: string) => {
      if (id === "@opencode/plugin") return { defineWindow: (setup: unknown) => ({ setup }) }
      if (id === "@opencode/ui") return new Proxy({}, { get: () => () => ({}) })
      if (id.startsWith(".")) {
        const base = path.resolve(path.dirname(resolved), id)
        return load(fs.existsSync(base) ? base : `${base}.js`)
      }
      throw new Error(`unexpected GUI dependency ${id}`)
    }
    const sandbox = createContext({
      module,
      exports: module.exports,
      require: localRequire,
      console,
      task: { spawn: () => ({}), defer: () => ({}) },
      setInterval: () => 0,
      clearInterval: () => {},
    })
    new Script(fs.readFileSync(resolved, "utf8"), { filename: resolved }).runInContext(sandbox)
    return module.exports
  }
  const exported = load(entryPath)
  if (typeof exported?.setup !== "function") throw new Error("GUI entry does not export defineWindow setup")
}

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

  validateGui(root, pkg)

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
    ["npm", "install", "--dry-run=false", "--ignore-scripts", "--no-save", "--install-strategy=nested", tarball],
    consumer,
  )
  if (install.code !== 0) fail(`npm install of packed artifact failed: ${install.stderr.slice(-1000)}`, tempDirs)

  const pluginDir = path.join(consumer, "node_modules", pkg.name)
  if (!fs.existsSync(pluginDir)) fail("installed package directory missing", tempDirs)

  const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, "package.json"), "utf8"))
  if (manifest.dependencies?.["@opencode-ai/plugin"])
    fail("packed artifact still depends on @opencode-ai/plugin", tempDirs)
  if (!manifest.dependencies?.zod) fail("packed artifact missing its zod dependency", tempDirs)

  validateGui(pluginDir, manifest)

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

  console.log(`smoke: OK — V2 entry, TUI, templates, tools and Psychoscript GUI load`)
  return 0
}

main().then(
  (code) => exit(code, tempDirs),
  (e) => fail(e instanceof Error ? e.message : String(e), tempDirs),
)
