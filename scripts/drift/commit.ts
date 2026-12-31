#!/usr/bin/env -S node --experimental-strip-types
import { readFileSync, realpathSync, writeFileSync } from "node:fs"

const header = /^(build|chore|ci|docs|feat|fix|perf|refactor|revert|style|test)((?:\([^()\r\n]+\))?!?):[ \t]*(?=\S)/i

/** Keep the agent's scope, breaking-change marker and explanation when supplied. */
export function botCommitMessage(message: string, type: "fix" | "docs" = "fix") {
  const text = message.trimStart()
  if (!text) return text
  const prefix = header.exec(text)
  if (prefix) return `${prefix[1].toLowerCase()}${prefix[2]}: ${text.slice(prefix[0].length)}`
  const outcome = text.replace(/^[A-Z][a-z]+\b/, (word) => word.toLowerCase())
  return `${type}(drift): ${outcome}`
}

// The fix agent runs this as its prepare-commit-msg hook, before gh-aw signs the commits.
if (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename) {
  const file = process.argv[2]
  writeFileSync(file, botCommitMessage(readFileSync(file, "utf8")))
}
