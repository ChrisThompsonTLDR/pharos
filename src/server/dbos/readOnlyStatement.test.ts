import { describe, expect, it } from 'vitest'
import { assertReadOnlyStatement } from './statements'

describe('assertReadOnlyStatement', () => {
  it.each([
    'query_to_xml',
    'query_to_xml_and_xmlschema',
    'cursor_to_xml',
    'cursor_to_xmlschema',
    'table_to_xml',
    'table_to_xml_and_xmlschema',
    'table_to_xmlschema',
    'schema_to_xml',
    'schema_to_xmlschema',
    'database_to_xml',
    'database_to_xml_and_xmlschema',
    'database_to_xmlschema',
  ])('refuses a SELECT that calls %s', (name) => {
    expect(() => assertReadOnlyStatement(`SELECT ${name}('select 1', true, false, '')`)).toThrow(
      /must not use/,
    )
  })

  it('accepts a plain SELECT', () => {
    expect(() => assertReadOnlyStatement('SELECT 1')).not.toThrow()
  })
})
