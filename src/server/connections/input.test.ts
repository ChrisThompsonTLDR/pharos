import { describe, expect, it } from 'vitest'
import { ConnectionInputError, parseConnectionInput } from './repository'

const writeUrl = 'postgres://writer:secret-pw@db.internal:5432/orders'

describe('parseConnectionInput', () => {
  it('trims names and treats empty text as not given', () => {
    expect(parseConnectionInput({ name: '  orders ', writeUrl, readUrl: '  ' })).toEqual({
      name: 'orders',
      writeUrl,
      readUrl: undefined,
      removeReadUrl: false,
    })
  })

  it.each([
    ['a NUL in the name', { name: 'or\u0000ders', writeUrl }, /name.*control/],
    ['a control character in the name', { name: 'or\tders', writeUrl }, /name.*control/],
    ['a NUL in the write url', { name: 'x', writeUrl: `${writeUrl}\u0000` }, /write url.*control/],
    [
      'a NUL in the read-only url',
      { name: 'x', writeUrl, readUrl: `${writeUrl}\u0000` },
      /read-only url.*control/,
    ],
    ['a name over 64 characters', { name: 'n'.repeat(65), writeUrl }, /at most 64/],
    ['a name that is not text', { name: 7, writeUrl }, /name must be text/],
  ])('refuses %s with an input error', (_label, body, message) => {
    expect(() => parseConnectionInput(body)).toThrow(ConnectionInputError)
    expect(() => parseConnectionInput(body)).toThrow(message)
  })

  it('accepts a name of exactly 64 characters', () => {
    expect(parseConnectionInput({ name: 'n'.repeat(64), writeUrl }).name).toHaveLength(64)
  })

  it('refuses a multi-host url, naming the reason and not echoing the url', () => {
    const attempt = () =>
      parseConnectionInput({
        name: 'x',
        writeUrl: 'postgres://u:secret-pw@h1:5432,h2:5432/db?target_session_attrs=read-write',
      })
    expect(attempt).toThrow(ConnectionInputError)
    expect(attempt).toThrow(/more than one host.*one server/)
    expect(attempt).not.toThrow(/secret-pw/)
  })

  it('does not mistake a comma in the password or the query for a second host', () => {
    expect(
      parseConnectionInput({
        name: 'x',
        writeUrl: 'postgres://u:pa%2Css@h1:5432/db?application_name=a,b',
      }).writeUrl,
    ).toBeDefined()
  })

  describe('url parameters', () => {
    const withQuery = (query: string) => `${writeUrl}?${query}`
    const parse = (query: string, sslRootCertDir?: string) =>
      parseConnectionInput({ name: 'x', writeUrl: withQuery(query) }, { sslRootCertDir })

    it.each(['host=/var/run/postgresql', 'hostaddr=10.0.0.1', 'sslkey=/etc/key', 'sslcert=/etc/c'])(
      'refuses %s, naming the parameter and not its value',
      (query) => {
        const name = query.split('=')[0] as string
        const attempt = () => parse(query)
        expect(attempt).toThrow(ConnectionInputError)
        expect(attempt).toThrow(new RegExp(`"${name}"`))
        expect(attempt).not.toThrow(/etc|10\.0|postgresql/)
      },
    )

    it('refuses an unknown parameter by name', () => {
      expect(() => parse('options=-c%20search_path%3Devil')).toThrow(/"options"/)
      expect(() => parse('sslmode=verify-full&mystery=1')).toThrow(/"mystery"/)
    })

    it.each(['sslmode=verify-full', 'application_name=ui&connect_timeout=5'])(
      'accepts %s',
      (query) => {
        expect(parse(query).writeUrl).toBe(withQuery(query))
      },
    )

    it('refuses sslrootcert when no directory is configured', () => {
      expect(() => parse('sslrootcert=/certs/ca.pem')).toThrow(
        /"sslrootcert".*PHAROS_SSL_ROOT_CERT_DIR/,
      )
    })

    it('accepts sslrootcert inside the configured directory only', () => {
      expect(parse('sslrootcert=/certs/ca.pem', '/certs').writeUrl).toBeDefined()
      expect(() => parse('sslrootcert=/etc/passwd', '/certs')).toThrow(/"sslrootcert"/)
      expect(() => parse('sslrootcert=/certs/../etc/passwd', '/certs')).toThrow(/"sslrootcert"/)
      expect(() => parse('sslrootcert=/certsx/ca.pem', '/certs')).toThrow(/"sslrootcert"/)
      expect(() => parse('sslrootcert=ca.pem', '/certs')).toThrow(/"sslrootcert"/)
    })

    it('checks the read-only url too', () => {
      expect(() =>
        parseConnectionInput({ name: 'x', writeUrl, readUrl: withQuery('host=/tmp') }),
      ).toThrow(/read-only url.*"host"/)
    })
  })
})
