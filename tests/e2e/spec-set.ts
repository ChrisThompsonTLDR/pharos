/**
 * A UI spec whose result does not depend on the Postgres version carries this tag. The harness
 * runs those tests once per supported schema in their own job (`independent`) and every other
 * test on each Postgres in the matrix (`database`); a local run without the variable runs both
 * (`all`). `tests/harness/spec-classes.json` says why each tagged test is independent, and
 * `scripts/spec-classes.test.ts` fails when the tags and that file disagree.
 */
export const pgIndependent = '@pg-independent'

export const specSets = ['all', 'database', 'independent'] as const
export type SpecSet = (typeof specSets)[number]

export function specSetFromEnv(env: Record<string, string | undefined>): SpecSet {
  const raw = env.E2E_SPEC_SET
  if (raw === undefined || raw === '') return 'all'
  const found = specSets.find((set) => set === raw)
  if (found === undefined) {
    throw new Error(`E2E_SPEC_SET=${raw} is not one of ${specSets.join(', ')}`)
  }
  return found
}

/** The Playwright `grep` and `grepInvert` options that select a set. */
export function specSetFilter(set: SpecSet): { grep?: RegExp; grepInvert?: RegExp } {
  const marked = new RegExp(pgIndependent)
  if (set === 'independent') return { grep: marked }
  if (set === 'database') return { grepInvert: marked }
  return {}
}
