import { rm } from "node:fs/promises"
import { build } from "vite"

await build()
// Only the compiled CommonJS file is a GUI entry. tsc preserves JSX.
await rm("./dist/src/v2/gui.jsx", { force: true })
await rm("./dist/src/v2/gui-library.jsx", { force: true })
