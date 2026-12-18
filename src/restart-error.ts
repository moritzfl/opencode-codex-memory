const RESTART_REQUIRED_KEY = "__opencodeCodexMemoryRestartRequired"

type RestartRequiredBrand = {
  [RESTART_REQUIRED_KEY]?: boolean
}

/** Mark host-lifecycle failures across loader realms without relying on instanceof. */
export function markRestartRequired<T>(value: T): T {
  if (value !== null && (typeof value === "object" || typeof value === "function")) {
    Object.defineProperty(value, RESTART_REQUIRED_KEY, { value: true, configurable: true })
  }
  return value
}

export function isRestartRequired(value: unknown): boolean {
  return value !== null && typeof value === "object" && (value as RestartRequiredBrand)[RESTART_REQUIRED_KEY] === true
}

export function asError(value: unknown): Error {
  if (value instanceof Error) return value
  if (value !== null && typeof value === "object" && typeof (value as { message?: unknown }).message === "string") {
    return value as Error
  }
  return new Error(String(value))
}
