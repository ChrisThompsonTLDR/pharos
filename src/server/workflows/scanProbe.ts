import { createHash } from 'node:crypto'
import type { ListRange, RangeRequest } from '../dbos/range'
import { type ReadSettings, readScanProbe, type ScanProbe } from '../dbos/read'
import { overviewCache } from '../overview/cache'
import { overviewConcurrency, overviewLimiter } from '../overview/limiter'

export function rangeKey(request: RangeRequest): string {
  return request.kind === 'preset' ? request.preset : `${request.fromMs}-${request.toMs}`
}

export async function cachedScanProbe(input: {
  readUrl: string
  requested: RangeRequest
  range: ListRange
  scan: number
  settings: ReadSettings
}): Promise<ScanProbe> {
  const digest = createHash('sha256').update(input.readUrl).digest('hex')
  const span = 'fromMs' in input.range ? input.range.toMs - input.range.fromMs : 'all'
  const key = `${digest}|scan-probe|${rangeKey(input.requested)}|${span}|${input.scan}`
  const { value } = await overviewCache.get(key, () =>
    overviewLimiter.run(digest, overviewConcurrency(input.settings.poolSize), () =>
      readScanProbe(input.readUrl, input.range, input.scan, input.settings),
    ),
  )
  return value
}
