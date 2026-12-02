import { gui } from "@opencode/plugin/gui/vite"
import { defineConfig } from "vite"

export default defineConfig({
  plugins: [gui({ entry: "src/v2/gui.tsx" })],
  // Solid has already compiled the JSX when esbuild sees the TypeScript pragma.
  esbuild: { jsx: "automatic" },
})
