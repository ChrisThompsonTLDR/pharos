/** The runner image holds no src, so scripts/dialogs.test.ts compares this with the app's value. */
export const firstActionSchema = 126

/**
 * Every file under src that renders a dialog, by role or through ScheduleDialog, with the dialog
 * the keyboard spec opens. scripts/dialogs.test.ts fails when a file with a dialog has no entry.
 */
export type DialogEntry = {
  file: string
  name: string
  /** True when the dialog belongs to an action that needs firstActionSchema or newer. */
  needsActions: boolean
}

export const dialogs: readonly DialogEntry[] = [
  { file: 'src/components/workflows/ActionBar.tsx', name: 'cancel a workflow', needsActions: true },
  {
    file: 'src/components/workflows/DeleteConfirm.tsx',
    name: 'delete a workflow',
    needsActions: true,
  },
  { file: 'src/components/workflows/ForkConfirm.tsx', name: 'fork a workflow', needsActions: true },
  {
    file: 'src/components/workflows/RestartConfirm.tsx',
    name: 'rewind a workflow',
    needsActions: true,
  },
  {
    file: 'src/components/workflows/EnqueueForm.tsx',
    name: 'enqueue a workflow',
    needsActions: true,
  },
  { file: 'src/components/workflows/SendForm.tsx', name: 'send a message', needsActions: true },
  {
    file: 'src/components/workflows/BulkConfirm.tsx',
    name: 'delete a selection',
    needsActions: true,
  },
  {
    file: 'src/components/queues/RegisterQueueForm.tsx',
    name: 'register a queue',
    needsActions: true,
  },
  {
    file: 'src/components/queues/DeleteQueueConfirm.tsx',
    name: 'delete a queue',
    needsActions: true,
  },
  {
    file: 'src/components/schedules/ScheduleForm.tsx',
    name: 'create a schedule',
    needsActions: true,
  },
  {
    file: 'src/components/schedules/BackfillForm.tsx',
    name: 'backfill a schedule',
    needsActions: true,
  },
  {
    file: 'src/components/schedules/ScheduleConfirm.tsx',
    name: 'delete a schedule',
    needsActions: true,
  },
  { file: 'src/routes/connections.tsx', name: 'delete a connection', needsActions: false },
]
