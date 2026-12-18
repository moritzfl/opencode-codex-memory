import type { CodexInteropOptions } from "./codex-interop.js"
import type { ClaudeImportOptions } from "./claude-import.js"
import { resolveDataRoot, resolveHomePath, setConfiguredHome } from "./paths.js"

type SharedConfig = { home: string; options: Record<string, unknown> }

/**
 * Structural form of a config value, independent of object identity.
 *
 * OpenCode can deliver the same config JSON from different module realms, with
 * different prototypes (or a null prototype). `isDeepStrictEqual` compares
 * prototypes and rejects those as conflicts. Canonicalizing by value accepts
 * equivalent objects across realms. `setupRuntimeOwner` delegates fresh loader
 * generations to one process-wide owner before this guard is called.
 */
function canonicalConfig(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalConfig).join(",")}]`
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalConfig(entry)}`).join(",")}}`
  }
  return JSON.stringify(value) ?? "null"
}

/** Plain, realm-independent copy so no cross-realm object is retained. */
function detach<T>(value: T): T {
  const copy = JSON.parse(JSON.stringify(value)) as T
  return copy
}

/** Check the effective home before applying options or touching DB handles. */
export function reserveMemoryConfig(
  active: SharedConfig | undefined,
  raw: Record<string, unknown> | undefined,
  directory: string,
): SharedConfig {
  const { home, ...options } = raw ?? {}
  const config = {
    home: resolveDataRoot(typeof home === "string" ? (resolveHomePath(home) ?? undefined) : undefined),
    options,
  }
  if (active && canonicalConfig(active) !== canonicalConfig(config)) {
    throw new Error(
      `Conflicting memory configuration for ${directory}. Configure one memory home and options for all locations in this OpenCode process.`,
    )
  }
  return active ?? detach(config)
}

/**
 * Effective plugin options + configuration diagnostics, owned by a leaf
 * module so both the plugin entry (writes) and the control tools (read for
 * memory_inspect) can reach them without an import cycle.
 *
 * Option names and defaults mirror codex's MemoriesToml/MemoriesConfig
 * (codex-rs/config/src/types.rs). Keep them 1:1 so the drift script and
 * manual syncing stay trivial; do not rename for taste. codex_interop,
 * claude_import, and home are opencode-facing knobs (Codex has no equivalent
 * of relocating just the memory files away from the host data dir).
 */
/** Codex MemoriesToml.version. Default v1; v2 is opt-in. */
export type MemoryVersion = "v1" | "v2"

export interface PluginOptionsState {
  generate_memories: boolean
  use_memories: boolean
  dedicated_tools: boolean
  disable_on_external_context: boolean
  version: MemoryVersion
  dual_write: boolean
  /** "provider/model", or a comma-separated fallback chain tried in order. */
  extract_model?: string
  /** Same format as extract_model. */
  consolidation_model?: string
  /** Service tier for memory consolidation, forwarded to the provider. */
  consolidation_service_tier?: string
  /** Resolved absolute plugin home (parent of memory.db + memories/). Unset = default. */
  home?: string
  max_raw_memories_for_consolidation: number
  max_unused_days: number
  max_rollout_age_days: number
  max_rollouts_per_startup: number
  min_rollout_idle_hours: number
  /**
   * Live-harness only. Not a Codex knob. When true, numeric ranges are not
   * clamped to MemoriesToml so tests can use e.g. min_rollout_idle_hours: 0.01.
   * Production configs must leave this unset.
   */
  test: boolean
  codex_interop: CodexInteropOptions
  claude_import: ClaudeImportOptions
}

const DEFAULT_PLUGIN_OPTIONS: PluginOptionsState = {
  generate_memories: true,
  use_memories: true,
  dedicated_tools: true,
  disable_on_external_context: false,
  version: "v1",
  dual_write: false,
  max_raw_memories_for_consolidation: 256,
  max_unused_days: 30,
  max_rollout_age_days: 10,
  max_rollouts_per_startup: 2,
  min_rollout_idle_hours: 6,
  test: false,
  codex_interop: { import: false, export: false },
  claude_import: { enabled: false },
}

export const pluginOptions: PluginOptionsState = {
  ...DEFAULT_PLUGIN_OPTIONS,
  codex_interop: { ...DEFAULT_PLUGIN_OPTIONS.codex_interop },
  claude_import: { ...DEFAULT_PLUGIN_OPTIONS.claude_import },
}

/** Splits an extract_model / consolidation_model value into its fallback chain. */
export function modelList(value?: string): string[] {
  return [
    ...new Set(
      (value ?? "")
        .split(",")
        .map((model) => model.trim())
        .filter(Boolean),
    ),
  ]
}

export function resetPluginOptions(): void {
  delete pluginOptions.extract_model
  delete pluginOptions.consolidation_model
  delete pluginOptions.consolidation_service_tier
  delete pluginOptions.home
  setConfiguredHome(undefined)
  Object.assign(pluginOptions, DEFAULT_PLUGIN_OPTIONS, {
    codex_interop: { ...DEFAULT_PLUGIN_OPTIONS.codex_interop },
    claude_import: { ...DEFAULT_PLUGIN_OPTIONS.claude_import },
  })
}

/**
 * Config problems noticed while applying plugin options (unknown keys,
 * malformed values). The plugin never hard-fails on bad options — codex uses
 * deny_unknown_fields, a plugin can only degrade — and console output from a
 * plugin is effectively invisible in the TUI, so the warnings are kept here
 * and surfaced by the memory_inspect tool as the user-facing check.
 */
const configWarnings: string[] = []

export function recordConfigWarning(message: string): void {
  configWarnings.push(message)
  console.warn(`[opencode-codex-memory] ${message}`)
}

export function getConfigWarnings(): readonly string[] {
  return configWarnings
}

/** Drop warnings from a previous apply pass (server boot / option re-apply). */
export function clearConfigWarnings(): void {
  configWarnings.length = 0
}

/** Test seam: options/warnings are module state, tests need a clean slate. */
export function resetConfigWarningsForTest(): void {
  clearConfigWarnings()
}
