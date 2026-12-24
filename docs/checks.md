# Checking the repository

Run `npm run check` before you push. It runs every check that needs no service, in this order, and stops at the first failure, naming it:

1. lint (`npm run lint`)
2. unit tests (`npm run test`), with the count of tests passed
3. shell tests (`npm run test:shell`), with the count of tests passed
4. contrast (`npm run check:contrast`)
5. no Tailwind Plus (`npm run check:tailwind-plus`)
6. type check (`npm run typecheck`), always last

It starts no container or server and runs no browser test.

## Commands it does not cover

Each of these needs something `npm run check` does not provide. The `test` scripts and `acceptance:sweep` call `scripts/test` with the suite of that name; when something is missing, it says what and how to get it (`scripts/test --help` lists the needs).

| Command | Needs |
| --- | --- |
| `npm run test:shell:browser` | Docker |
| `npm run test:store` | Docker and GNU `timeout`, or Postgres servers of your own |
| `npm run test:contract` | The same as `npm run test:store` |
| `npm run test:e2e` | Docker, and `npm ci --prefix tests` |
| `npm run acceptance:data` | The 10-million-row data, generated into a Postgres |
| `npm run acceptance:sweep` | The 10-million-row data and a Postgres |
| `npm run acceptance:verdict` | The results of an acceptance sweep |

## Quoting test counts

A test count quoted in a pull request names the command that produced it. The same suite run under two configurations prints two different numbers, so the command is part of the number.
