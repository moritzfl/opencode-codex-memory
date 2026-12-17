import { cp, rm } from "node:fs/promises"

// Psychoscript GUI plugins are loaded directly as CommonJS; no bundle step.
// Keep editor-only type declarations out of the runtime asset folder.
await rm("dist/gui", { recursive: true, force: true })
await cp("src/v2/gui", "dist/gui", {
  recursive: true,
  filter: (source) => !source.endsWith("tsconfig.json"),
})
