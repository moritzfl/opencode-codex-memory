import solid from "@opentui/solid/bun-plugin"
import { rm } from "node:fs/promises"

const result = await Bun.build({
  entrypoints: ["./src/v2/tui.tsx"],
  outdir: "./dist/src/v2",
  target: "bun",
  format: "esm",
  packages: "external",
  plugins: [solid],
})
if (!result.success) throw new AggregateError(result.logs, "TUI build failed")
// tsc may emit preserved JSX for declarations; only the Solid-compiled JS ships.
// Depending on the TypeScript/OpenTUI versions, these files may not exist.
await rm("./dist/src/v2/tui.jsx", { force: true })
await rm("./dist/src/v2/tui-library.jsx", { force: true })
