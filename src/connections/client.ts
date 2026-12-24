import { createIsomorphicFn } from '@tanstack/react-start'
import { getRequest } from '@tanstack/react-start/server'
import {
  type ActiveGate,
  activeGate,
  type ConnectionsView,
  connectionsView,
} from '../server/connections/endpoints'
import type { ConnectionForEdit } from '../server/connections/repository'
import { getConnectionDeps } from '../server/runtime'

export type { ConnectionSummary } from '../server/connections/repository'
export type { ActiveGate, ConnectionForEdit, ConnectionsView }

export const loadActiveGate = createIsomorphicFn()
  .server((): Promise<ActiveGate> => activeGate(getConnectionDeps(), getRequest()))
  .client(async (): Promise<ActiveGate> => {
    const response = await fetch('/api/active-connection/gate', {
      headers: { accept: 'application/json' },
    })
    if (!response.ok) {
      throw new Error(`the active connection could not be checked: HTTP ${response.status}`)
    }
    return response.json()
  })

export const loadConnections = createIsomorphicFn()
  .server((): Promise<ConnectionsView> => connectionsView(getConnectionDeps(), getRequest()))
  .client(async (): Promise<ConnectionsView> => {
    const response = await fetch('/api/connections', { headers: { accept: 'application/json' } })
    if (!response.ok) {
      throw new Error(`the connections could not be read: HTTP ${response.status}`)
    }
    return response.json()
  })

export type FormInput = {
  name: string
  readUrl: string
  writeUrl: string
  removeReadUrl: boolean
}

async function send(
  csrfToken: string | null,
  method: string,
  path: string,
  body?: unknown,
): Promise<Response> {
  const headers: Record<string, string> = { accept: 'application/json' }
  if (csrfToken !== null) {
    headers['x-csrf-token'] = csrfToken
  }
  if (body !== undefined) {
    headers['content-type'] = 'application/json'
  }
  return fetch(path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

export type Problem = { name: string; message: string }
export type Failure = { message: string; problems: Problem[] }

async function failureOf(response: Response): Promise<Failure> {
  const body: unknown = await response.json().catch(() => null)
  if (typeof body === 'object' && body !== null && 'message' in body) {
    const problems =
      'failures' in body && Array.isArray(body.failures)
        ? body.failures.map((item: Problem) => ({ name: item.name, message: item.message }))
        : []
    return { message: String(body.message), problems }
  }
  throw new Error(`the server answered HTTP ${response.status}`)
}

async function failureMessage(response: Response): Promise<string> {
  return (await failureOf(response)).message
}

export async function saveConnection(
  csrfToken: string | null,
  id: string | null,
  input: FormInput,
): Promise<Failure | null> {
  const body = {
    name: input.name,
    readUrl: input.readUrl,
    writeUrl: input.writeUrl,
    removeReadUrl: input.removeReadUrl,
  }
  const response =
    id === null
      ? await send(csrfToken, 'POST', '/api/connections', body)
      : await send(csrfToken, 'PUT', `/api/connections/${id}`, body)
  return response.ok ? null : failureOf(response)
}

export async function checkSavedConnection(
  csrfToken: string | null,
  id: string,
): Promise<string | null> {
  const response = await send(csrfToken, 'POST', `/api/connections/${id}/check`)
  return response.ok ? null : failureMessage(response)
}

export async function readConnectionForEdit(
  id: string,
): Promise<{ connection: ConnectionForEdit } | { error: string }> {
  const response = await send(null, 'GET', `/api/connections/${id}`)
  return response.ok
    ? { connection: await response.json() }
    : { error: await failureMessage(response) }
}

export async function removeConnection(
  csrfToken: string | null,
  id: string,
): Promise<string | null> {
  const response = await send(csrfToken, 'DELETE', `/api/connections/${id}`)
  return response.ok ? null : failureMessage(response)
}

export async function switchConnection(csrfToken: string | null, id: string): Promise<void> {
  const response = await send(csrfToken, 'PUT', '/api/active-connection', { id })
  if (!response.ok) {
    throw new Error(await failureMessage(response))
  }
}
