/**
 * OpenCode 2 server entry point.
 */
import { Plugin } from "@opencode/plugin"
import { setup } from "./plugin.js"
import { setupRuntimeOwner } from "./runtime-owner.js"

export default Plugin.define({
  id: "opencode-codex-memory",
  setup: (ctx) => setupRuntimeOwner(ctx, setup),
})
