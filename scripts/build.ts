import { $ } from "bun"
import { cp, rm } from "node:fs/promises"
import { createRequire } from "node:module"
import { dirname, resolve } from "node:path"

const require = createRequire(import.meta.url)
const typescript = require.resolve("typescript/package.json")
const tsc = resolve(dirname(typescript), require(typescript).bin.tsc)

await rm("dist", { recursive: true, force: true })
await $`node ${tsc}`
await $`${process.execPath} scripts/build-tui.ts`
await $`${process.execPath} scripts/build-gui.ts`
await cp("src/templates", "dist/src/templates", { recursive: true })
await cp("opencode.json", "dist/opencode.json")
