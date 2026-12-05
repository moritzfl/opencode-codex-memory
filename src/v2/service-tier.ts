import { MEMORIZE_AGENT_ID } from "./agents.js"

/**
 * codex's consolidation_service_tier applies only to the consolidation agent.
 * OpenCode 2 forwards unknown keys in the request-options object to the
 * selected provider, where `serviceTier` is the portable spelling used by the
 * OpenAI, Anthropic and Google protocols.
 */
export function applyConsolidationServiceTier(
  event: { agent?: string; options?: Record<string, unknown> } | undefined,
  tier: string | undefined,
): void {
  if (!tier || event?.agent !== MEMORIZE_AGENT_ID) return
  event.options ??= {}
  event.options.serviceTier = tier
}
