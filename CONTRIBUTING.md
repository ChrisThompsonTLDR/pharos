# Contributing

You need Node 26.13.1 or newer and git. Fork the repository, then:

```sh
git clone https://github.com/<your account>/pharos.git
cd pharos
npm ci
npm run check
```

`npm run check` runs the lint, the unit tests, the shell tests, the contrast check and the type check. It needs no Docker, no database and no browser. GitHub runs the same checks and a production build (`npm run build`) on your pull request.

- **One test file:** `scripts/test src/server/config.test.ts`. `scripts/test` alone runs the tests that your change selects, and `scripts/test --help` lists every suite.
- **Tests against a real Postgres and a browser:** `npm run test:store`, `npm run test:contract`, `npm run test:shell:browser` and `npm run test:e2e` need Docker; [docs/checks.md](docs/checks.md) lists what each needs. GitHub does not run them, so say in the pull request which ones you ran.
- **Formatting:** `npx biome check --write .` fixes what it can.
- **Commit messages:** [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/), such as `fix: keep the time range when the filter changes`. A breaking change carries `!` after its type.

Every change needs a test that fails without it. Report a security problem as [SECURITY.md](SECURITY.md) says, not in an issue.
