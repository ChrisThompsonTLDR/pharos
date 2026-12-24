import { describe, expect, it } from 'vitest'
import { classify, hasRole, isSafeMethod, scheduleActionOf, workflowActionOf } from './policy'

describe('hasRole', () => {
  it('orders viewer below operator below admin', () => {
    expect(hasRole('viewer', 'viewer')).toBe(true)
    expect(hasRole('viewer', 'operator')).toBe(false)
    expect(hasRole('operator', 'operator')).toBe(true)
    expect(hasRole('operator', 'admin')).toBe(false)
    expect(hasRole('admin', 'viewer')).toBe(true)
    expect(hasRole('admin', 'operator')).toBe(true)
  })
})

describe('classify', () => {
  it('leaves only the health check, the login page and the sign-in calls public', () => {
    expect(classify('GET', '/health')).toEqual({ public: true })
    expect(classify('GET', '/login')).toEqual({ public: true })
    expect(classify('GET', '/login/')).toEqual({ public: true })
    expect(classify('GET', '/api/auth/csrf')).toEqual({ public: true })
    expect(classify('GET', '/api/auth/session')).toEqual({ public: true })
    expect(classify('POST', '/api/auth/login')).toEqual({ public: true })
    expect(classify('GET', '/api/auth/oidc/login')).toEqual({ public: true })
    expect(classify('GET', '/api/auth/oidc/callback')).toEqual({ public: true })
    expect(classify('POST', '/api/auth/oidc/callback')).toEqual({ role: 'admin' })
    expect(classify('POST', '/health')).toEqual({ role: 'admin' })
  })

  it('lets a viewer read everything', () => {
    expect(classify('GET', '/')).toEqual({ role: 'viewer' })
    expect(classify('GET', '/api/workflows')).toEqual({ role: 'viewer' })
    expect(classify('GET', '/api/workflows/abc')).toEqual({ role: 'viewer' })
    expect(classify('GET', '/api/executors')).toEqual({ role: 'viewer' })
    expect(classify('HEAD', '/api/queues')).toEqual({ role: 'viewer' })
  })

  it('lets a signed-in user of any role sign out', () => {
    expect(classify('POST', '/api/auth/logout')).toEqual({ role: 'viewer' })
  })

  it.each([
    '/api/workflows/abc/cancel',
    '/api/workflows/abc/resume',
    '/api/workflows/abc/fork',
    '/api/workflows/abc/rewind',
    '/api/workflows/abc/messages',
    '/api/queues/q1/enqueue',
    '/api/schedule-actions/pause',
    '/api/schedule-actions/resume',
    '/api/schedule-actions/trigger',
    '/api/schedule-actions/backfill',
    '/API/Schedule-Actions/Trigger',
    '/api/schedule-actions/%62ackfill',
    '/api/schedule-actions/pause/',
    '/api/schedule-actions/resume/',
    '/api/schedule-actions/trigger/',
    '/api/schedule-actions/backfill/',
  ])('requires an operator for POST %s', (path) => {
    expect(classify('POST', path)).toEqual({ role: 'operator' })
  })

  it.each([
    ['DELETE', '/api/workflows/abc'],
    ['POST', '/api/workflows/bulk-cancel'],
    ['POST', '/api/queues'],
    ['DELETE', '/api/queues/q1'],
    ['POST', '/api/schedules'],
    ['DELETE', '/api/schedules/nightly'],
    ['POST', '/api/audit'],
    ['PUT', '/api/audit/7'],
    ['PATCH', '/api/audit/7'],
    ['DELETE', '/api/audit/7'],
    ['POST', '/api/users'],
    ['PATCH', '/api/users/7'],
    ['DELETE', '/api/users/7'],
    ['PUT', '/api/settings'],
    ['POST', '/api/something/nobody/planned'],
    ['POST', '/api/workflows/abc/cancel/'],
    ['POST', '/api/workflow-actions/delete'],
    ['POST', '/api/workflow-actions/DELETE'],
    ['POST', '/api/workflow-actions/delete/'],
    ['POST', '/api/workflows/abc/delete'],
    ['POST', '/api/schedule-actions/delete'],
    ['POST', '/api/schedule-actions/update'],
    ['POST', '/api/schedule-actions/create'],
    ['POST', '/api/schedule-actions/DELETE'],
    ['POST', '/api/schedule-actions/delete/'],
    ['POST', '/api/schedule-actions/update/'],
    ['POST', '/api/schedule-actions/create/'],
    ['POST', '/api/schedule-actions/unplanned'],
    ['POST', '/api/schedule-actions/context'],
    ['POST', '/api/schedules/nightly/pause'],
    ['POST', '/api/schedules/nightly/resume'],
  ])('requires an admin for %s %s, including anything not listed', (method, path) => {
    expect(classify(method, path)).toEqual({ role: 'admin' })
  })
})

describe('admin-only reads', () => {
  it.each([
    '/audit-log',
    '/audit-log/',
    '/audit-log/123',
    '/api/audit',
    '/api/audit-log',
    '/api/audit/export',
    '/api/users',
    '/api/users/7',
    '/api/settings',
    '/api/settings/connections',
    '/api/workflow-actions/delete-scope',
    '/API/Workflow-Actions/Delete-Scope',
    '/api/workflow-actions/delete-scope/',
    '/users',
    '/settings',
    '/settings/connections',
  ])('requires an admin for GET %s', (path) => {
    expect(classify('GET', path)).toEqual({ role: 'admin' })
    expect(classify('HEAD', path)).toEqual({ role: 'admin' })
  })

  it('lets a viewer read the workflow list, however the path is spelled', () => {
    for (const path of [
      '/api/workflows',
      '/api/workflows/',
      '/API/Workflows',
      '/api/%77orkflows',
    ]) {
      expect(classify('GET', path)).toEqual({ role: 'viewer' })
    }
    expect(classify('POST', '/api/workflows')).toEqual({ role: 'admin' })
  })

  it('leaves the other screens readable by a viewer', () => {
    expect(classify('GET', '/workflows')).toEqual({ role: 'viewer' })
    expect(classify('GET', '/api/userland')).toEqual({ role: 'viewer' })
  })
})

describe('path variants cannot slip past the policy', () => {
  it.each([
    '/Users',
    '/USERS/7',
    '/Audit-Log',
    '/AUDIT-LOG/',
    '/API/connections/7',
    '/Api/Users',
    '/%63onnections',
    '/%43onnections',
    '/connections%2F',
    '//connections',
    '///audit-log',
    '/./connections',
    '/x/../connections',
    '/api//users',
    '/api/./settings',
    '/api/connections%2F7',
    '/%61pi/users',
    '/api/%75sers',
    '/connections/%2e%2e/connections',
    '/Settings/%2E',
  ])('requires an admin to read %s', (path) => {
    expect(classify('GET', path)).toEqual({ role: 'admin' })
  })

  it.each([
    ['POST', '/API/WORKFLOWS/abc/cancel', 'operator'],
    ['POST', '/api//workflows/abc/%63ancel', 'operator'],
    ['PUT', '/API/ACTIVE-CONNECTION', 'viewer'],
    ['POST', '/Api/Auth/Logout', 'viewer'],
  ] as const)('keeps the role of %s %s at %s', (method, path, role) => {
    expect(classify(method, path)).toEqual({ role })
  })

  it.each([
    '/%',
    '/%zz',
    '/users%2',
    '/%E0%A4%A',
    '/%2563onnections',
    '/connections%00',
    '/api/%0d%0a',
    '/api\\users',
  ])('refuses %s whoever asks', (path) => {
    expect(classify('GET', path)).toEqual({ refuse: 'bad_path' })
    expect(classify('POST', path)).toEqual({ refuse: 'bad_path' })
  })

  it('does not let a case or encoding variant of a public route through as anything else', () => {
    expect(classify('GET', '/Login')).toEqual({ public: true })
    expect(classify('GET', '/%6cogin')).toEqual({ public: true })
    expect(classify('POST', '/API/AUTH/LOGIN')).toEqual({ public: true })
  })
})

describe('index detection', () => {
  it('lets a viewer recheck the indexes, which only reads the catalog', () => {
    expect(classify('POST', '/api/index-coverage/recheck')).toEqual({ role: 'viewer' })
  })

  it('refuses any other way in to it', () => {
    expect(classify('PUT', '/api/index-coverage/recheck')).toEqual({ role: 'admin' })
    expect(classify('DELETE', '/api/index-coverage/recheck')).toEqual({ role: 'admin' })
    expect(classify('POST', '/api/index-coverage')).toEqual({ role: 'admin' })
  })
})

describe('connections', () => {
  it('lets any signed-in user list connections and switch the one they use', () => {
    expect(classify('GET', '/api/connections')).toEqual({ role: 'viewer' })
    expect(classify('GET', '/api/connections/')).toEqual({ role: 'viewer' })
    expect(classify('PUT', '/api/active-connection')).toEqual({ role: 'viewer' })
  })

  it('lets any signed-in user ask whether the active connection is usable', () => {
    expect(classify('GET', '/api/active-connection/gate')).toEqual({ role: 'viewer' })
    expect(classify('GET', '/API/Active-Connection/Gate')).toEqual({ role: 'viewer' })
  })

  it.each([
    ['GET', '/connections'],
    ['GET', '/connections/'],
    ['GET', '/api/connections/7'],
    ['GET', '/api/connections/7/'],
    ['POST', '/api/connections'],
    ['PUT', '/api/connections/7'],
    ['DELETE', '/api/connections/7'],
    ['POST', '/api/connections/7'],
    ['POST', '/api/connections/7/check'],
    ['POST', '/api/connections/7/check/'],
    ['GET', '/api/connections/7/check'],
    ['GET', '/api/connections/7/anything/else'],
    ['POST', '/API/Connections/7/Check'],
    ['POST', '/api/connections/%37/check'],
  ])('requires an admin for %s %s', (method, path) => {
    expect(classify(method, path)).toEqual({ role: 'admin' })
  })

  it('does not let a viewer change anyone else through the switch route', () => {
    expect(classify('DELETE', '/api/active-connection')).toEqual({ role: 'admin' })
    expect(classify('POST', '/api/active-connection')).toEqual({ role: 'admin' })
  })
})

describe('isSafeMethod', () => {
  it('treats only GET, HEAD and OPTIONS as safe', () => {
    expect(['GET', 'HEAD', 'OPTIONS'].every(isSafeMethod)).toBe(true)
    expect(['POST', 'PUT', 'PATCH', 'DELETE'].some(isSafeMethod)).toBe(false)
  })
})

describe('workflow actions carry the id in the body, so odd ids cannot change the route', () => {
  it.each(['cancel', 'resume', 'fork', 'rewind', 'enqueue', 'send'])(
    'requires an operator for POST /api/workflow-actions/%s',
    (action) => {
      expect(classify('POST', `/api/workflow-actions/${action}`)).toEqual({ role: 'operator' })
      expect(workflowActionOf('POST', `/api/workflow-actions/${action}`)).toBe(action)
    },
  )

  it('requires an admin for delete and for any action nobody listed', () => {
    expect(classify('POST', '/api/workflow-actions/delete')).toEqual({ role: 'admin' })
    expect(classify('POST', '/api/workflow-actions/launch')).toEqual({ role: 'admin' })
    expect(classify('POST', '/api/workflow-actions/cancel/')).toEqual({ role: 'admin' })
    expect(classify('PUT', '/api/workflow-actions/cancel')).toEqual({ role: 'admin' })
  })

  it('lets a viewer read the queues the Enqueue form offers but never run Enqueue or Send', () => {
    expect(classify('GET', '/api/workflow-actions/enqueue')).toEqual({ role: 'viewer' })
    expect(classify('PUT', '/api/workflow-actions/send')).toEqual({ role: 'admin' })
    expect(classify('POST', '/api/workflow-actions/send/')).toEqual({ role: 'admin' })
  })

  it('lets a viewer read the scope of an action but never run one', () => {
    expect(classify('GET', '/api/workflow-actions/cancel-scope')).toEqual({ role: 'viewer' })
    expect(classify('POST', '/api/workflow-actions/cancel-scope')).toEqual({ role: 'admin' })
  })

  it('keeps the count of a deletion from a viewer and an operator, and names the action for the audit', () => {
    expect(classify('GET', '/api/workflow-actions/delete-scope')).toEqual({ role: 'admin' })
    expect(classify('HEAD', '/api/workflow-actions/delete-scope')).toEqual({ role: 'admin' })
    expect(classify('GET', '/api/workflow-actions/delete-scope/')).toEqual({ role: 'admin' })
    expect(classify('HEAD', '/api/workflow-actions/delete-scope/')).toEqual({ role: 'admin' })
    expect(workflowActionOf('POST', '/api/workflow-actions/delete')).toBe('delete')
  })

  it('lets a viewer read the schedule context a confirmation shows but never run a schedule action', () => {
    expect(classify('GET', '/api/schedule-actions/context')).toEqual({ role: 'viewer' })
    expect(classify('GET', '/api/schedule-actions/context/')).toEqual({ role: 'viewer' })
    expect(classify('PUT', '/api/schedule-actions/pause')).toEqual({ role: 'admin' })
    expect(classify('DELETE', '/api/schedule-actions/delete')).toEqual({ role: 'admin' })
  })

  it('names a schedule action for the audit only for a POST to a known route', () => {
    for (const action of ['pause', 'resume', 'delete', 'trigger', 'backfill', 'update', 'create']) {
      expect(scheduleActionOf('POST', `/api/schedule-actions/${action}`)).toBe(`schedule_${action}`)
    }
    expect(scheduleActionOf('POST', '/api/schedule-actions/trigger/')).toBe('schedule_trigger')
    expect(scheduleActionOf('GET', '/api/schedule-actions/pause')).toBeNull()
    expect(scheduleActionOf('POST', '/api/schedule-actions/context')).toBeNull()
    expect(scheduleActionOf('POST', '/api/workflow-actions/cancel')).toBeNull()
    expect(scheduleActionOf('POST', '/api/%73chedule-actions/PAUSE')).toBe('schedule_pause')
  })

  it('names an action only for a POST', () => {
    expect(workflowActionOf('GET', '/api/workflow-actions/cancel')).toBeNull()
    expect(workflowActionOf('POST', '/api/workflows')).toBeNull()
    expect(workflowActionOf('POST', '/api/%77orkflow-actions/CANCEL')).toBe('cancel')
  })
})

describe('events and streams reads', () => {
  it.each([
    '/api/workflow-communication',
    '/api/workflow-communication-value',
    '/API/Workflow-Communication',
  ])('let a viewer read %s, and never anyone less', (path) => {
    expect(classify('GET', path)).toEqual({ role: 'viewer' })
  })

  it.each([
    ['POST', '/api/workflow-communication'],
    ['DELETE', '/api/workflow-communication-value'],
  ])('keep %s %s admin-only, as every write not named is', (method, path) => {
    expect(classify(method, path)).toEqual({ role: 'admin' })
  })
})

describe('payload reads', () => {
  it.each([
    '/api/workflow-payloads',
    '/api/workflow-payload-load',
    '/api/workflow-payloads/',
    '/API/Workflow-Payloads',
  ])('let a viewer read %s, and never anyone less', (path) => {
    expect(classify('GET', path)).toEqual({ role: 'viewer' })
  })

  it.each([
    ['POST', '/api/workflow-payloads'],
    ['PUT', '/api/workflow-payload-load'],
    ['DELETE', '/api/workflow-payloads'],
  ])('keep %s %s admin-only, as every write not named is', (method, path) => {
    expect(classify(method, path)).toEqual({ role: 'admin' })
  })
})

describe('queue actions are admin-only, and the count of a deletion is kept from lower roles', () => {
  it('lets a viewer read the queue list', () => {
    expect(classify('GET', '/api/queues')).toEqual({ role: 'viewer' })
    expect(classify('GET', '/api/queues/')).toEqual({ role: 'viewer' })
    expect(classify('HEAD', '/api/queues/')).toEqual({ role: 'viewer' })
    expect(classify('GET', '/queues')).toEqual({ role: 'viewer' })
  })

  it.each([
    '/api/queue-actions/register',
    '/api/queue-actions/register/',
    '/api/queue-actions/delete',
    '/api/queue-actions/delete/',
    '/API/Queue-Actions/Delete',
    '/api/queue-actions/delete-scope',
    '/api/queue-actions/unplanned',
  ])('requires an admin for POST %s', (path) => {
    expect(classify('POST', path)).toEqual({ role: 'admin' })
  })

  it.each(['PUT', 'PATCH', 'DELETE'])('requires an admin for %s on a queue action', (method) => {
    expect(classify(method, '/api/queue-actions/delete')).toEqual({ role: 'admin' })
    expect(classify(method, '/api/queue-actions/register/')).toEqual({ role: 'admin' })
  })

  it.each([
    '/api/queue-actions/delete-scope',
    '/api/queue-actions/delete-scope/',
    '/API/QUEUE-ACTIONS/DELETE-SCOPE',
    '/api/queue-actions/./delete-scope',
    '/api/queue-actions/x/../delete-scope',
  ])('keeps the count behind %s from a viewer and an operator', (path) => {
    expect(classify('GET', path)).toEqual({ role: 'admin' })
    expect(classify('HEAD', path)).toEqual({ role: 'admin' })
  })

  it('names a queue action for the audit only for a POST to a route that runs one', () => {
    expect(workflowActionOf('POST', '/api/queue-actions/register')).toBe('register_queue')
    expect(workflowActionOf('POST', '/api/queue-actions/delete')).toBe('delete_queue')
    expect(workflowActionOf('GET', '/api/queue-actions/delete')).toBeNull()
    expect(workflowActionOf('POST', '/api/queue-actions/delete-scope')).toBeNull()
    expect(workflowActionOf('POST', '/api/queue-actions/register/')).toBe('register_queue')
    expect(workflowActionOf('POST', '/api/queue-actions/delete/')).toBe('delete_queue')
    expect(workflowActionOf('POST', '/api/workflow-actions/cancel/')).toBe('cancel')
  })

  it('lets an operator enqueue onto a queue with the same route as every other Enqueue', () => {
    expect(classify('POST', '/api/workflow-actions/enqueue')).toEqual({ role: 'operator' })
  })
})

describe('bulk actions', () => {
  it.each(['cancel', 'resume'])('requires an operator for bulk %s, scope and start', (action) => {
    expect(classify('POST', `/api/bulk-actions/${action}/scope`)).toEqual({ role: 'operator' })
    expect(classify('POST', `/api/bulk-actions/${action}/start`)).toEqual({ role: 'operator' })
  })

  it.each(['scope', 'start'])('requires an admin for bulk delete %s', (step) => {
    expect(classify('POST', `/api/bulk-actions/delete/${step}`)).toEqual({ role: 'admin' })
    expect(classify('POST', `/API/Bulk-Actions/DELETE/${step}`)).toEqual({ role: 'admin' })
    expect(classify('POST', `/api/bulk-actions/delete/${step}/`)).toEqual({ role: 'admin' })
  })

  it.each([
    '/api/bulk-actions/cancel/scope/',
    '/api/bulk-actions/cancel/start/',
    '/api/bulk-actions/resume/scope/',
    '/api/bulk-actions/run/stop/',
    '/api/bulk-actions/launch/start',
    '/api/bulk-actions/cancel',
  ])('fails closed to an admin for the variant POST %s', (path) => {
    expect(classify('POST', path)).toEqual({ role: 'admin' })
  })

  it('refuses a viewer every read of a run but lets an operator poll one', () => {
    for (const path of [
      '/api/bulk-actions/run',
      '/api/bulk-actions/run/',
      '/API/Bulk-Actions/Run',
    ]) {
      expect(classify('GET', path)).toEqual({ role: 'operator' })
      expect(classify('HEAD', path)).toEqual({ role: 'operator' })
    }
    expect(classify('POST', '/api/bulk-actions/run')).toEqual({ role: 'admin' })
  })

  it('lets an operator stop a run and nobody use another method', () => {
    expect(classify('POST', '/api/bulk-actions/run/stop')).toEqual({ role: 'operator' })
    expect(classify('PUT', '/api/bulk-actions/run/stop')).toEqual({ role: 'admin' })
    expect(classify('DELETE', '/api/bulk-actions/cancel/start')).toEqual({ role: 'admin' })
  })

  it('names each route for the audit entry of a refusal, trailing slash included', () => {
    expect(workflowActionOf('POST', '/api/bulk-actions/cancel/scope')).toBe('bulk-cancel')
    expect(workflowActionOf('POST', '/api/bulk-actions/resume/start')).toBe('bulk-resume')
    expect(workflowActionOf('POST', '/api/bulk-actions/delete/start/')).toBe('bulk-delete')
    expect(workflowActionOf('POST', '/API/BULK-ACTIONS/DELETE/SCOPE')).toBe('bulk-delete')
    expect(workflowActionOf('POST', '/api/bulk-actions/run/stop/')).toBe('bulk-stop')
    expect(workflowActionOf('GET', '/api/bulk-actions/delete/start')).toBeNull()
  })
})
