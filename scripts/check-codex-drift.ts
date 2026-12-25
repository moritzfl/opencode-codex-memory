/**
 * check-codex-drift.ts — report how far opencode-codex-memory has drifted from the
 * codex memory implementation it was ported from.
 *
 * It answers two questions against a local codex checkout:
 *   1. Do all mapped codex source files still exist? (catches renames/moves)
 *   2. What changed in codex's memory code since the commit we last audited?
 *
 * Usage:
 *   CODEX_REPO=/path/to/codex node --experimental-strip-types scripts/check-codex-drift.ts
 *   node --experimental-strip-types scripts/check-codex-drift.ts /path/to/codex
 *
 * Exit codes:
 *   0  aligned: pinned ref present, all mapped paths exist, no upstream changes
 *   1  drift:   mapped path missing, or upstream memory code changed since ref
 *   2  usage/setup error (no codex checkout, bad map, etc.)
 */
import { spawnSync, type SpawnSyncReturns } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(scriptDir, "..")
const mapFile = path.join(repoRoot, "codex-map.yaml")

const err = (message: string) => process.stderr.write(`\x1b[31m${message}\x1b[0m\n`)
const warn = (message: string) => process.stdout.write(`\x1b[33m${message}\x1b[0m\n`)
const ok = (message: string) => process.stdout.write(`\x1b[32m${message}\x1b[0m\n`)
const info = (message: string) => process.stdout.write(`${message}\n`)

/** Read a top-level scalar key: `key: value` */
function yamlScalar(lines: readonly string[], key: string): string | undefined {
  const line = lines.find((candidate) => candidate.startsWith(`${key}:`))
  return line
    ?.slice(key.length + 1)
    .replace(/^\s+/, "")
    .replaceAll('"', "")
}

/** Items of a top-level list block `name:` whose entries look like `  - value`. */
function yamlList(lines: readonly string[], name: string): string[] {
  const values: string[] = []
  const start = new RegExp(`^${name}:\\s*$`)
  let active = false
  for (const line of lines) {
    if (start.test(line)) {
      active = true
      continue
    }
    if (active && /^[^\s#]/.test(line)) active = false
    if (!active || !/^\s*-\s/.test(line)) continue
    const value = line
      .replace(/^\s*-\s*/, "")
      .replaceAll('"', "")
      .replace(/\s+$/, "")
    if (value) values.push(value)
  }
  return values
}

/** Every `theirs:` value from the mappings block. */
function yamlTheirs(lines: readonly string[]): string[] {
  return lines
    .filter((line) => /^\s*theirs:\s*/.test(line))
    .map((line) => line.replace(/^\s*theirs:\s*/, "").replaceAll('"', ""))
}

function main(): number {
  if (!fs.existsSync(mapFile)) {
    err(`codex-map.yaml not found at ${mapFile}`)
    return 2
  }
  const rawRepo = process.argv[2] || process.env.CODEX_REPO || ""
  if (!rawRepo) {
    err("No codex checkout given. Set CODEX_REPO or pass it as $1.")
    err("  CODEX_REPO=/path/to/codex node --experimental-strip-types scripts/check-codex-drift.ts")
    return 2
  }
  const lines = fs.readFileSync(mapFile, "utf8").split(/\r?\n/)
  const codexRef = yamlScalar(lines, "codex_ref")
  const codexRefDate = yamlScalar(lines, "codex_ref_date")
  if (codexRef === undefined || codexRefDate === undefined) return 2
  if (!codexRef) {
    err("codex_ref missing from codex-map.yaml")
    return 2
  }

  const runGit = (repo: string, args: string[]): SpawnSyncReturns<string> =>
    spawnSync("git", ["-C", repo, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })

  const toplevel = runGit(rawRepo, ["rev-parse", "--show-toplevel"])
  if (toplevel.status !== 0 || !toplevel.stdout.trim()) {
    err(`CODEX_REPO (${rawRepo}) is not a git checkout.`)
    return 2
  }
  const codexRepo = toplevel.stdout.trim()
  const git = (args: string[]) => runGit(codexRepo, args)

  info(`codex checkout : ${codexRepo}`)
  info(`pinned ref     : ${codexRef} (${codexRefDate})`)
  const headResult = git(["rev-parse", "--verify", "HEAD"])
  if (headResult.status !== 0) return 2
  const codexHead = headResult.stdout.trim()
  info(`codex HEAD     : ${codexHead}`)
  // The diff below runs against the local HEAD; a stale checkout reports a
  // false "aligned". Compare with the last fetched upstream (no network here).
  const upstream = git(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"])
  if (upstream.status === 0) {
    const count = git(["rev-list", "--count", "HEAD..@{u}"])
    const behind = count.status === 0 ? Number.parseInt(count.stdout.trim(), 10) : 0
    if (behind > 0) {
      warn(`checkout is ${behind} commit(s) behind ${upstream.stdout.trim()} — pull before trusting this report.`)
      return 2
    }
  }
  info("")

  let drift = 0
  const hasObject = (spec: string) => git(["cat-file", "-e", spec]).status === 0

  // --- 1. Pinned ref present in the checkout? ---------------------------------
  if (!hasObject(`${codexRef}^{commit}`)) {
    warn(`Pinned ref ${codexRef} is not in this codex checkout.`)
    warn(`  -> 'git -C ${codexRepo} fetch' or update codex_ref in codex-map.yaml.`)
    drift = 1
  }

  // --- 2. Do all mapped codex files still exist? ------------------------------
  info("== Mapped path existence ==")
  let missing = 0
  const theirs = [...new Set(yamlTheirs(lines).filter(Boolean))].sort()
  for (const mapped of theirs) {
    if (!hasObject(`HEAD:${mapped}`)) {
      err(`MISSING  ${mapped}`)
      missing += 1
      drift = 1
    }
  }
  if (missing === 0) {
    ok("All mapped codex paths exist.")
  } else {
    err(`${missing} mapped codex path(s) missing — likely moved/renamed upstream.`)
  }
  info("")

  // --- 3. Upstream changes in watched memory code since the pinned ref --------
  info(`== Upstream changes since ${codexRef} ==`)
  const watch = yamlList(lines, "watch_paths")
  if (!watch.length) {
    err("No watch_paths defined in codex-map.yaml.")
    return 2
  }
  if (!hasObject(`${codexRef}^{commit}`)) {
    warn("Cannot diff: pinned ref not present in checkout (see above).")
  } else {
    for (const item of watch) {
      if (!hasObject(`HEAD:${item}`) && !hasObject(`${codexRef}:${item}`)) {
        err(`Invalid watch path (absent at both refs): ${item}`)
        return 2
      }
    }
    const diff = git(["diff", "--stat", `${codexRef}..HEAD`, "--", ...watch])
    if (diff.status !== 0) return 2
    const stat = diff.stdout.replace(/\n+$/, "")
    if (!stat) {
      ok(`No changes in watched memory code since ${codexRef}.`)
    } else {
      warn("Watched memory code changed upstream:")
      info(stat)
      info("Review with:")
      info(`  git -C "${codexRepo}" diff ${codexRef}..HEAD -- ${watch.join(" ")}`)
      drift = 1
    }
  }
  info("")

  // --- Summary ----------------------------------------------------------------
  if (drift === 0) {
    ok("ALIGNED — no drift detected. Nothing to do.")
    return 0
  }
  warn("DRIFT DETECTED — review above, port intentionally, then bump codex_ref")
  warn(`in codex-map.yaml to ${codexHead} once re-audited.`)
  return 1
}

process.exitCode = main()
