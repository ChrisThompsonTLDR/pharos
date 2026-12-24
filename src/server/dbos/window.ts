export const supportedSchemaVersions = { min: 125, max: 142 } as const

export const supportedPostgresMajors = { min: 15, max: 19 } as const

export const dbosSchema = 'dbos'

export function schemaVersionSupported(version: number): boolean {
  return version >= supportedSchemaVersions.min && version <= supportedSchemaVersions.max
}

export function postgresMajorSupported(major: number): boolean {
  return major >= supportedPostgresMajors.min && major <= supportedPostgresMajors.max
}

export function unsupportedSchemaVersionMessage(version: number): string {
  return `unsupported schema version ${version} (supported ${supportedSchemaVersions.min} to ${supportedSchemaVersions.max})`
}

export function unsupportedPostgresVersionMessage(version: string): string {
  return `unsupported Postgres version ${version} (supported ${supportedPostgresMajors.min} to ${supportedPostgresMajors.max})`
}
