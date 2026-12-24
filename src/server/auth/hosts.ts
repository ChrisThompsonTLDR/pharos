const hostPattern =
  /^(\[[0-9a-f:.]+\]|[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*)(?::([0-9]{1,5}))?$/

type ParsedHost = { name: string; port: string | null }

function parseHost(value: string): ParsedHost | null {
  const match = hostPattern.exec(value.trim().toLowerCase())
  if (match === null) {
    return null
  }
  const port = match[2] ?? null
  if (port !== null && (Number(port) < 1 || Number(port) > 65_535)) {
    return null
  }
  return { name: match[1] as string, port }
}

export class AllowedHostsError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AllowedHostsError'
  }
}

export function parseAllowedHosts(value: string | undefined, name: string): string[] {
  if (value === undefined || value.trim() === '') {
    return []
  }
  return value.split(',').map((entry) => {
    const parsed = parseHost(entry)
    if (parsed === null) {
      throw new AllowedHostsError(
        `${name} must be a comma-separated list of host names or addresses, each optionally with :port; "${entry.trim()}" is not one`,
      )
    }
    return parsed.port === null ? parsed.name : `${parsed.name}:${parsed.port}`
  })
}

export function isLoopbackName(name: string): boolean {
  return (
    name === 'localhost' ||
    name.endsWith('.localhost') ||
    name === '[::1]' ||
    name === '::1' ||
    /^127\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}$/.test(name)
  )
}

export function hostAllowed(
  hostHeader: string,
  loopbackOnly: boolean,
  allowed: readonly string[],
): boolean {
  if (!loopbackOnly && allowed.length === 0) {
    return true
  }
  const parsed = parseHost(hostHeader)
  if (parsed === null) {
    return false
  }
  if (isLoopbackName(parsed.name)) {
    return true
  }
  return allowed.some((entry) => {
    const wanted = parseHost(entry)
    return (
      wanted !== null &&
      wanted.name === parsed.name &&
      (wanted.port === null || wanted.port === parsed.port)
    )
  })
}
