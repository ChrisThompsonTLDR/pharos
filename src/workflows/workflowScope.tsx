import { createContext, useContext, useEffect } from 'react'
import type { FilterField, ScanBound } from '../server/dbos/filters'
import type { ContainsLimit } from '../server/dbos/listOrder'

export type WorkflowScope = {
  applications: string[]
  applicationsNote: string | null
  application: string
  limitedBy: FilterField[]
  containsLimit: ContainsLimit | null
  searchBounded: boolean
  scan: ScanBound | null
}

export const WorkflowScopeContext = createContext<((scope: WorkflowScope | null) => void) | null>(
  null,
)

export function usePublishWorkflowScope(scope: WorkflowScope) {
  const publish = useContext(WorkflowScopeContext)
  if (publish === null) {
    throw new Error('the workflow scope needs the root route to provide it')
  }
  const key = JSON.stringify(scope)
  useEffect(() => {
    publish(JSON.parse(key) as WorkflowScope)
    return () => publish(null)
  }, [key, publish])
}
