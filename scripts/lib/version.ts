/** Parse OpenCode's stable or historical beta-NNN version format. */
export function parseVersion(value: string) {
  const match = value.trim().match(/^(\d+)\.(\d+)\.(\d+)(?:-beta-(\d+))?$/)
  if (!match) return null
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])] as const,
    beta: match[4] ? Number(match[4]) : null,
  }
}

/** Compare versions numerically, with a stable release newer than its beta. */
export function versionGte(a: string, b: string): boolean {
  const av = parseVersion(a)
  const bv = parseVersion(b)
  if (!av || !bv) return false
  for (let i = 0; i < av.core.length; i++) {
    if (av.core[i] !== bv.core[i]) return av.core[i] > bv.core[i]
  }
  if (av.beta === null || bv.beta === null) return av.beta === null
  return av.beta >= bv.beta
}
