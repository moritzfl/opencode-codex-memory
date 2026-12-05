import { z } from "zod"

export type ToolContext = {
  sessionID: string
  messageID?: string
  agent?: string
  directory?: string
  worktree?: string
  abort?: AbortSignal
  signal?: AbortSignal
  metadata?: () => void
  ask?: (request: { permission: string; patterns: string[]; always: string[]; metadata: unknown }) => Promise<void>
  [key: string]: unknown
}

export interface ToolDefinition {
  description: string
  /** Zod object implementing StandardSchemaV1, accepted by the OpenCode 2 tool registry. */
  input: z.ZodObject<any>
  execute: (args: any, ctx: any) => Promise<any>
}

/** OpenCode 2-only tool definition; no legacy SDK tool helper. */
export function tool(definition: {
  description: string
  args: z.ZodRawShape
  execute: (args: any, ctx: ToolContext) => Promise<any>
}): ToolDefinition {
  return {
    description: definition.description,
    input: z.object(definition.args),
    execute: definition.execute,
  }
}

export const schema = z
