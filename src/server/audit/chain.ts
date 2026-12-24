import type pg from 'pg'

export type ChainStatus =
  | { state: 'empty' }
  | {
      state: 'intact'
      throughId: string
      chainedRows: number
      headHash: string
    }
  | {
      state: 'broken'
      brokenAtId: string
      reason: string
      chainedRows: number
    }

type Row = {
  chained_rows: number
  head_id: string | null
  head_hash: string | null
  bad_id: string | null
  bad_reason: string | null
  unchained_id: string | null
}

const verifyQuery = `
WITH chained AS (
  SELECT a.id, a.chain_seq, a.row_hash,
         lag(a.chain_seq) OVER w AS prev_seq,
         lag(a.row_hash) OVER w AS prev_hash,
         audit_log_canonical(a) AS canonical
    FROM audit_log a
   WHERE a.chain_seq IS NOT NULL
  WINDOW w AS (ORDER BY a.chain_seq)
), bad AS (
  SELECT id,
         CASE WHEN chain_seq <> COALESCE(prev_seq, 0) + 1
              THEN 'a row before this one is missing'
              ELSE 'this row was changed after it was written' END AS reason
    FROM chained
   WHERE chain_seq <> COALESCE(prev_seq, 0) + 1
      OR row_hash IS DISTINCT FROM
         sha256(COALESCE(prev_hash, ''::bytea) || convert_to(canonical, 'UTF8'))
   ORDER BY chain_seq
   LIMIT 1
), head AS (
  SELECT id, row_hash FROM chained ORDER BY chain_seq DESC LIMIT 1
), unchained AS (
  SELECT min(a.id) AS id
    FROM audit_log a
   WHERE a.chain_seq IS NULL
     AND a.id > (SELECT min(c.id) FROM chained c)
)
SELECT (SELECT count(*) FROM chained)::int AS chained_rows,
       (SELECT id::text FROM head) AS head_id,
       (SELECT encode(row_hash, 'hex') FROM head) AS head_hash,
       (SELECT id::text FROM bad) AS bad_id,
       (SELECT reason FROM bad) AS bad_reason,
       (SELECT id::text FROM unchained) AS unchained_id`

export async function verifyChain(pool: pg.Pool): Promise<ChainStatus> {
  const result = await pool.query<Row>(verifyQuery)
  const row = result.rows[0]
  if (row === undefined) {
    throw new Error('the chain check returned no row')
  }
  if (row.chained_rows === 0) {
    return { state: 'empty' }
  }
  const candidates: { id: string; reason: string }[] = []
  if (row.bad_id !== null) {
    candidates.push({ id: row.bad_id, reason: row.bad_reason ?? 'this row is wrong' })
  }
  if (row.unchained_id !== null) {
    candidates.push({
      id: row.unchained_id,
      reason: 'this row was written without a hash, after the chain began',
    })
  }
  const first = candidates.sort((a, b) => Number(BigInt(a.id) - BigInt(b.id)))[0]
  if (first !== undefined) {
    return {
      state: 'broken',
      brokenAtId: first.id,
      reason: first.reason,
      chainedRows: row.chained_rows,
    }
  }
  if (row.head_id === null || row.head_hash === null) {
    throw new Error('the chain has rows but no head')
  }
  return {
    state: 'intact',
    throughId: row.head_id,
    chainedRows: row.chained_rows,
    headHash: row.head_hash,
  }
}

export const anchorIntervalMs = 15 * 60 * 1000

export function describeChain(status: ChainStatus): string {
  if (status.state === 'empty') {
    return 'audit chain: no chained entries yet'
  }
  if (status.state === 'broken') {
    return `audit chain BROKEN at entry #${status.brokenAtId} (${status.reason}); ${status.chainedRows} chained entries`
  }
  return `audit chain intact through entry #${status.throughId}; ${status.chainedRows} chained entries; head hash ${status.headHash}`
}

export function startChainAnchor(
  pool: pg.Pool,
  log: (message: string) => void,
  logError: (message: string, error: unknown) => void,
  intervalMs: number = anchorIntervalMs,
): () => void {
  const announce = async () => {
    try {
      log(describeChain(await verifyChain(pool)))
    } catch (error) {
      logError('the audit chain could not be checked', error)
    }
  }
  void announce()
  const timer = setInterval(() => void announce(), intervalMs)
  timer.unref()
  return () => clearInterval(timer)
}
