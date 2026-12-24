export function runIdFromEnv(): string {
  const id = process.env.E2E_RUN_ID
  return id !== undefined && id !== '' ? id.replace(/[^a-zA-Z0-9]/g, '') : 'local'
}

export const fixtureImageRepositories = { py: 'dbos-ui-fx-py', ts: 'dbos-ui-fx-ts' } as const

// Every image a run tags is keyed by its run id, so the run removes exactly its own images and
// jobs sharing one Docker daemon never delete each other's.
export function fixtureImageTag(
  kind: keyof typeof fixtureImageRepositories,
  sdk: string,
  sourceHash: string,
  runId: string,
): string {
  return `${fixtureImageRepositories[kind]}:${sdk}-${sourceHash}-${runId}`
}

export function uiImageTag(runId: string): string {
  return `dbos-ui:e2e-${runId}`
}

export function runnerImageTag(runId: string): string {
  return `dbos-ui-e2e-runner:${runId}`
}

// The run whose containers build the fixtures. `down` removes them by this name when a stop cut the build.
export function fixtureBuildRun(runId: string): string {
  return `fxbuild-${runId}`
}

// Docker reference filters that match every image of one run.
export function runImageFilters(runId: string): string[] {
  return [
    uiImageTag(runId),
    runnerImageTag(runId),
    ...Object.values(fixtureImageRepositories).map((repository) => `${repository}:*-${runId}`),
  ]
}
