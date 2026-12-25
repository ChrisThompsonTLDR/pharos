# Versions, upgrades and releases

One page for two readers: an operator who wants to know what changes between releases and how to upgrade safely, and a maintainer who cuts a release.

## What a version number means

Releases are tagged `vMAJOR.MINOR.PATCH`. The number is computed from the Conventional Commits on `main` since the previous tag, never chosen by hand:

| Commits since the last tag | Next version |
| -------------------------- | ------------ |
| A commit with `!` after its type or a `BREAKING CHANGE:` footer | Major |
| A `feat` | Minor |
| Only `fix` or `perf` | Patch |
| Only `docs`, `ci`, `test`, `chore`, `refactor`, `style` | No release |

Before 1.0.0 the app is still settling. A minor release can add features, widen or narrow what is supported (below) and change a default; the release notes list every breaking change with its upgrade steps, so read them before you upgrade. A breaking change bumps the major version even before 1.0.0, so the first one makes the version 1.0.0. After 1.0.0 a minor or patch release does not break a documented setting, route or file format; a major one can.

What a release can change, and where you read it:

- **The app's own store migrates forward on start and has no down migration.** Every release applies the migrations it carries when it starts. The `-- Down Migration` sections in `migrations/` are not run by the app, and a store that records a migration the running version does not know is refused. A rollback to an older image therefore needs a restore of a store backup taken before the upgrade: see [Backups of the app's own store](operations.md#backups-of-the-apps-own-store).
- **The supported DBOS schema window and the supported Postgres range can change in a minor release.** The window widens after a version has been run against a real database and can narrow when a version is dropped. The current values are in [Requirements and supported versions](operations.md#requirements-and-supported-versions); a change is announced in the release notes of the release that makes it.
- **The encryption key.** Connection strings are encrypted under `PHAROS_ENCRYPTION_KEY`. A release does not change the key. If you start a release with a different key than the store was written with, every connection reports `key_mismatch` and an admin enters its URLs again; nothing else is lost.

## Upgrading

The steps below are run by `scripts/verify-upgrade.sh` before a release: it starts the compose example from the newest tag with that tag's image and a store, then switches the same store to the image under test and requires `GET /health` to answer `200 {"status":"ok"}`.

1. Read the [release notes](https://github.com/christhompsontldr/pharos/releases) of every release between yours and the target, in particular the breaking changes and upgrade steps.
2. Back up the store (`pg_dump`, see [Backups of the app's own store](operations.md#backups-of-the-apps-own-store)) and keep `PHAROS_ENCRYPTION_KEY` unchanged.
3. Fetch the compose files of the target release (from a version whose example used other names, first see [Keeping the data of the old compose example](operations.md#keeping-the-data-of-the-old-compose-example)), and set `PHAROS_IMAGE` to the image of the target release, `ghcr.io/christhompsontldr/pharos:<version>` (see [Running a release without a build](operations.md#running-a-release-without-a-build)).
4. Run `docker compose -f compose.example.yaml up -d --wait --wait-timeout 300`. The app applies its store migrations on start and answers `GET /health` with `503` until they are done.
5. Check that `GET /health` answers `200 {"status":"ok"}`, then open Connections and read the connection check of each connection.
6. To go back, stop the app, restore the backup into an empty store and start the older image. Without a backup there is no way back, because the store has no down migration.

## Cutting a release

`main` keeps the version `0.0.0`; the tag names the release. Before a tag is made, a maintainer confirms that these are green:

1. `npm run check`: lint, unit tests, shell tests, contrast, no Tailwind Plus, type check.
2. The browser tests and the store tests (`npm run test:e2e`, `npm run test:store`, `npm run test:contract`, `npm run test:shell:browser`), against the supported DBOS schema and Postgres versions.
3. The security review, `docs/security-review.md`: no finding of severity Medium or higher is open. A finding is fixed, or accepted with `Accepted by <name>: <reason>`, before the release.
4. `scripts/verify-upgrade.sh` and `scripts/verify-quick-start.sh` against the image to be released.

Pushing a tag `vX.Y.Z` then starts `.github/workflows/release.yml`. It runs the checks of `.github/workflows/ci.yml` again, sets the version of the tag with `scripts/set-release-version.ts` in the build tree, builds the image from the `Dockerfile`, runs `scripts/verify-image.sh` against it with the expected version, and only then pushes it to `ghcr.io/christhompsontldr/pharos` as `<version>` and `<major>.<minor>` (never `latest`). The minor version moves only for the highest release of that minor version: running the release of an older patch again pushes its `<version>` alone. A tag that is not of the form `vX.Y.Z`, or a red step, publishes nothing.

The release notes list what the release changes in the supported windows, the settings and the store, with the upgrade steps.
