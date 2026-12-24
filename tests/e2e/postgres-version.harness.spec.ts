import { expect, test } from '@playwright/test'
import { loadStack, query } from './support.ts'

const stack = loadStack()

function imageMajor(image: string): number {
  const match = /^postgres:(\d+)\./.exec(image)
  if (match?.[1] === undefined) {
    throw new Error(
      `the stack's Postgres image is not an exact postgres:<major>.<minor> tag: ${image}`,
    )
  }
  return Number(match[1])
}

const major = (n: string) => Math.floor(Number(n) / 10000)

test.describe(`Postgres ${imageMajor(stack.postgresImage)}`, () => {
  test('the server runs the major named by the stack image', async () => {
    const [row] = await query<{ n: string }>(
      stack.adminUrl,
      "select current_setting('server_version_num') as n",
    )
    expect(major(row?.n ?? '0')).toBe(imageMajor(stack.postgresImage))
  })

  for (const fixture of stack.fixtures) {
    test(`${fixture.id}: the DBOS database and the app's store are on that one server`, async () => {
      const sql = "select current_setting('server_version_num') as n"
      const [dbos] = await query<{ n: string }>(fixture.readOnlyUrl, sql)
      const [store] = await query<{ n: string }>(fixture.storeUrl, sql)
      expect(major(dbos?.n ?? '0')).toBe(imageMajor(stack.postgresImage))
      expect(major(store?.n ?? '0')).toBe(imageMajor(stack.postgresImage))
    })
  }
})
