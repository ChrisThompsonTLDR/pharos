import { createFileRoute, useRouteContext, useSearch } from '@tanstack/react-router'
import {
  CountsPanel,
  DurationsPanel,
  OldestEnqueuedPanel,
  QueueWaitPanel,
  RatesPanel,
} from '../components/overview/OverviewPanels'
import { ListNoConnection } from '../components/workflows/ListStates'

export const Route = createFileRoute('/')({
  component: OverviewScreen,
})

function OverviewScreen() {
  const { connections, session } = useRouteContext({ from: '__root__' })
  const search = useSearch({ from: '__root__' })
  if (connections?.activeId == null) {
    return (
      <div className="grid gap-4 p-4">
        <h1 className="text-[18px] font-semibold">Overview</h1>
        <ListNoConnection canManage={session.user?.role === 'admin'} linkToManage={false} />
      </div>
    )
  }
  const props = {
    connectionId: connections.activeId,
    range: { range: search.range, from: search.from, to: search.to },
  }
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-4 p-4">
      <h1 className="text-[18px] font-semibold">Overview</h1>
      <CountsPanel {...props} />
      <RatesPanel {...props} />
      <div className="grid grid-cols-[minmax(0,1fr)] gap-4 lg:grid-cols-2">
        <QueueWaitPanel {...props} />
        <OldestEnqueuedPanel {...props} />
      </div>
      <DurationsPanel {...props} />
    </div>
  )
}
