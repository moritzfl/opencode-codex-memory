/**
 * OpenCode 2 entry point. The package main and ./v2 export resolve here.
 * Memory V1/V2 remain learning formats; OpenCode 1.x host support was removed
 * at 1.0.0.
 */
export { default } from "./v2/index.js"
export { applyPluginOptions } from "./options-runtime.js"
export { handleSessionDeleted } from "./session-actions.js"
