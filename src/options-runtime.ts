import { closeDb } from "./db.js"
import { dataRoot, resolveHomePath, setConfiguredHome } from "./paths.js"
import {
  pluginOptions,
  recordConfigWarning,
  clearConfigWarnings,
  resetPluginOptions,
  modelList,
} from "./options.js"

const KNOWN_OPTION_KEYS = new Set([
  "generate_memories",
  "use_memories",
  "dedicated_tools",
  "disable_on_external_context",
  "version",
  "dual_write",
  "extract_model",
  "consolidation_model",
  "consolidation_service_tier",
  "max_raw_memories_for_consolidation",
  "max_unused_days",
  "max_rollout_age_days",
  "max_rollouts_per_startup",
  "min_rollout_idle_hours",
  "test",
  "home",
  "codex_interop",
  "claude_import",
])
const KNOWN_CODEX_INTEROP_KEYS = new Set(["import", "export", "codex_home"])
const KNOWN_CLAUDE_IMPORT_KEYS = new Set(["enabled", "claude_home", "projects"])

// codex clamps numeric knobs in From<MemoriesToml> for MemoriesConfig
// (config/src/types.rs); mirror the exact ranges. Non-finite values fall back
// to the default.
function clampInt(key: string, value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    recordConfigWarning(`${key} must be a finite number; using default ${fallback}`)
    return fallback
  }
  return Math.min(max, Math.max(min, Math.floor(value)))
}

/** Finite number, no Codex range clamp. Used only when options.test is true. */
function finiteNumber(key: string, value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    recordConfigWarning(`${key} must be a finite number; using default ${fallback}`)
    return fallback
  }
  return value
}

/**
 * `modelFallback`: keep comma-separated model chains (OpenCode 2 only).
 * OpenCode 1.x retries quota errors for about 70s per attempt before the
 * plugin sees them, so V1 uses only the first model.
 */
export function applyPluginOptions(opts: Record<string, unknown>, { modelFallback = false } = {}): void {
  // Fresh pass per apply so memory_inspect never shows warnings for keys the
  // caller has since fixed. server() clears too, for boots without options.
  const previousDb = dataRoot()
  clearConfigWarnings()
  resetPluginOptions()
  const raw = opts as Record<string, unknown>
  for (const key of Object.keys(opts)) {
    if (!KNOWN_OPTION_KEYS.has(key)) {
      // codex uses deny_unknown_fields; a plugin can only warn (recorded for
      // memory_inspect). Covers typos and the deliberately unimplemented
      // min_rate_limit_remaining_percent.
      recordConfigWarning(`unknown/unsupported option '${key}' ignored`)
    }
  }
  for (const key of [
    "generate_memories",
    "use_memories",
    "dedicated_tools",
    "disable_on_external_context",
    "dual_write",
  ] as const) {
    if (!(key in raw)) continue
    if (typeof raw[key] === "boolean") pluginOptions[key] = raw[key]
    else recordConfigWarning(`${key} must be a boolean; using default ${pluginOptions[key]}`)
  }
  // options.test: live-harness only. Skips MemoriesToml numeric clamps.
  if ("test" in raw) {
    if (typeof raw.test === "boolean") pluginOptions.test = raw.test
    else recordConfigWarning("test must be a boolean; using default false")
  }
  for (const key of ["extract_model", "consolidation_model"] as const) {
    if (!(key in raw)) continue
    const models = typeof raw[key] === "string" ? modelList(raw[key]) : []
    if (models.length === 0) {
      recordConfigWarning(
        `${key} must be a "provider/model" string or comma-separated list; using the opencode model default`,
      )
      continue
    }
    // A shared V1/V2 config is valid: V1 quietly runs the first model only.
    pluginOptions[key] = modelFallback ? models.join(", ") : models[0]
  }
  if ("consolidation_service_tier" in raw) {
    if (typeof raw.consolidation_service_tier === "string" && raw.consolidation_service_tier.trim()) {
      pluginOptions.consolidation_service_tier = raw.consolidation_service_tier.trim()
    } else {
      recordConfigWarning("consolidation_service_tier must be a non-empty string; using the host default")
    }
  }
  const testing = pluginOptions.test
  if ("version" in raw) {
    if (raw.version === "v1" || raw.version === "v2") pluginOptions.version = raw.version
    else recordConfigWarning('version must be "v1" or "v2"; using default v1')
  }
  if ("max_raw_memories_for_consolidation" in opts)
    pluginOptions.max_raw_memories_for_consolidation = testing
      ? finiteNumber("max_raw_memories_for_consolidation", opts.max_raw_memories_for_consolidation, 256)
      : clampInt("max_raw_memories_for_consolidation", opts.max_raw_memories_for_consolidation, 1, 4096, 256)
  if ("max_unused_days" in opts)
    pluginOptions.max_unused_days = testing
      ? finiteNumber("max_unused_days", opts.max_unused_days, 30)
      : clampInt("max_unused_days", opts.max_unused_days, 0, 365, 30)
  if ("max_rollout_age_days" in opts)
    pluginOptions.max_rollout_age_days = testing
      ? finiteNumber("max_rollout_age_days", opts.max_rollout_age_days, 10)
      : clampInt("max_rollout_age_days", opts.max_rollout_age_days, 0, 90, 10)
  if ("max_rollouts_per_startup" in opts)
    pluginOptions.max_rollouts_per_startup = testing
      ? finiteNumber("max_rollouts_per_startup", opts.max_rollouts_per_startup, 2)
      : clampInt("max_rollouts_per_startup", opts.max_rollouts_per_startup, 1, 128, 2)
  if ("min_rollout_idle_hours" in opts)
    pluginOptions.min_rollout_idle_hours = testing
      ? finiteNumber("min_rollout_idle_hours", opts.min_rollout_idle_hours, 6)
      : clampInt("min_rollout_idle_hours", opts.min_rollout_idle_hours, 1, 48, 6)
  if ("home" in raw) {
    if (typeof raw.home !== "string") {
      recordConfigWarning("home must be a string; using the OpenCode data dir")
    } else {
      const resolved = resolveHomePath(raw.home)
      if (!resolved) {
        recordConfigWarning("home must be an absolute path (tilde ~ is ok); using the OpenCode data dir")
      } else {
        pluginOptions.home = resolved
        setConfiguredHome(resolved)
        const envHome = process.env.OPENCODE_CODEX_MEMORY_HOME
        if (envHome) {
          const envResolved = resolveHomePath(envHome)
          if (envResolved && envResolved !== resolved) {
            recordConfigWarning("OPENCODE_CODEX_MEMORY_HOME ignored because home option is set")
          }
        }
      }
    }
  }
  if ("codex_interop" in opts) {
    const raw = opts.codex_interop
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      const o = raw as Record<string, unknown>
      for (const key of Object.keys(o)) {
        if (!KNOWN_CODEX_INTEROP_KEYS.has(key)) {
          recordConfigWarning(`unknown codex_interop option '${key}' ignored`)
        }
      }
      if ("import" in o && typeof o.import !== "boolean") {
        recordConfigWarning("codex_interop.import must be a boolean; using false")
      }
      if ("export" in o && typeof o.export !== "boolean") {
        recordConfigWarning("codex_interop.export must be a boolean; using false")
      }
      if ("codex_home" in o && (typeof o.codex_home !== "string" || o.codex_home.length === 0)) {
        recordConfigWarning("codex_interop.codex_home must be a non-empty string; using the default Codex home")
      }
      pluginOptions.codex_interop = {
        import: o.import === true,
        export: o.export === true,
        ...(typeof o.codex_home === "string" && o.codex_home.length > 0 ? { codex_home: o.codex_home } : {}),
      }
    } else {
      recordConfigWarning("codex_interop must be an object like { import, export, codex_home }; ignored")
    }
  }
  if ("claude_import" in opts) {
    const raw = opts.claude_import
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      const o = raw as Record<string, unknown>
      for (const key of Object.keys(o)) {
        if (!KNOWN_CLAUDE_IMPORT_KEYS.has(key)) {
          recordConfigWarning(`unknown claude_import option '${key}' ignored`)
        }
      }
      if ("enabled" in o && typeof o.enabled !== "boolean") {
        recordConfigWarning("claude_import.enabled must be a boolean; using false")
      }
      if ("claude_home" in o && (typeof o.claude_home !== "string" || o.claude_home.length === 0)) {
        recordConfigWarning("claude_import.claude_home must be a non-empty string; using ~/.claude")
      }
      let projects: string[] | undefined
      if ("projects" in o) {
        if (Array.isArray(o.projects) && o.projects.every((p) => typeof p === "string")) {
          projects = (o.projects as string[]).filter((p) => p.length > 0)
        } else {
          recordConfigWarning("claude_import.projects must be an array of strings; ignoring allowlist")
        }
      }
      pluginOptions.claude_import = {
        enabled: o.enabled === true,
        ...(typeof o.claude_home === "string" && o.claude_home.length > 0 ? { claude_home: o.claude_home } : {}),
        ...(projects && projects.length > 0 ? { projects } : {}),
      }
    } else {
      recordConfigWarning("claude_import must be an object like { enabled, claude_home, projects }; ignored")
    }
  }
  if (dataRoot() !== previousDb) closeDb()
}
