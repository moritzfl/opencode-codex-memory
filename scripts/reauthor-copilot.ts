import { execFileSync } from "node:child_process"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { botCommitMessage } from "./drift/commit.ts"

const COPILOT = "198982749+Copilot@users.noreply.github.com"
const TRAILER = `Co-authored-by: copilot-swe-agent[bot] <${COPILOT}>`

/**
 * A Copilot session commits in the name of the account that started it. Rewrite such commits in base..head
 * to the bot and return the new head. Trees are untouched; later commits keep their author and committer.
 */
export function reauthor(cwd: string, base: string, head: string, owner: string, name: string, email: string) {
  const git = (args: string[], input?: string, env: Record<string, string> = {}) =>
    execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", input, env: { ...process.env, ...env } })
  if (git(["rev-list", "--merges", `${base}..${head}`]).trim()) return head

  const account = `\\d+\\+${owner.replace(/[^A-Za-z0-9-]/g, "")}@users\\.noreply\\.github\\.com`
  const byAccount = new RegExp(`^${account}$`, "i")
  const accountTrailer = new RegExp(`^co-authored-by:.*<${account}>[ \\t]*\\n?`, "gim")
  const copilotTrailer = new RegExp(`^co-authored-by:.*<${COPILOT.replace(/[.+]/g, "\\$&")}>`, "im")
  const rewritten = new Map<string, string>()
  const commits = git(["rev-list", "--reverse", "--topo-order", `${base}..${head}`])

  for (const sha of commits.split("\n").filter(Boolean)) {
    const format = "%T%x00%P%x00%an%x00%ae%x00%aI%x00%cn%x00%ce%x00%cI%x00%B"
    const [tree, parent, an, ae, ad, cn, ce, cd, body] = git(["show", "-s", `--format=${format}`, sha]).split("\0")
    const fromCopilot = ae === COPILOT || (byAccount.test(ae!) && copilotTrailer.test(body!))
    const newParent = rewritten.get(parent!) ?? parent!
    if (!fromCopilot && newParent === parent) continue

    let message = `${body!.trimEnd()}\n`
    if (fromCopilot) {
      message = `${message.replace(accountTrailer, "").trimEnd()}\n`
      const files = git(["diff", "--name-only", parent!, sha]).trim()
      message = botCommitMessage(message, /^codex-map\.yaml$/.test(files) ? "docs" : "fix")
      if (!copilotTrailer.test(message)) message += `\n${TRAILER}\n`
    }
    const commit = git(["commit-tree", tree!, "-p", newParent, "-F", "-"], message, {
      GIT_AUTHOR_NAME: fromCopilot ? name : an!,
      GIT_AUTHOR_EMAIL: fromCopilot ? email : ae!,
      GIT_AUTHOR_DATE: ad!,
      GIT_COMMITTER_NAME: fromCopilot ? name : cn!,
      GIT_COMMITTER_EMAIL: fromCopilot ? email : ce!,
      GIT_COMMITTER_DATE: cd!,
    })
    rewritten.set(sha, commit.trim())
  }
  const tip = git(["rev-parse", head]).trim()
  return rewritten.get(tip) ?? tip
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [base, head, owner, name, email] = process.argv.slice(2)
  if (!base || !head || !owner || !name || !email) {
    throw new Error("Usage: reauthor-copilot <base> <head> <owner> <bot-name> <bot-email>")
  }
  console.log(reauthor(process.cwd(), base, head, owner, name, email))
}
