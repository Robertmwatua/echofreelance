# API boot and a sleeping database

## What went wrong

On 28 November the API crash-looped for about twenty minutes and only `/courses` and the
sign-in pages showed it — every request failed while the container restarted over and over.
The logs said the same thing each time:

```
Error: P1001: Can't reach database server at ep-cold-tree-….neon.tech:5432
```

The start command was:

```sh
npx prisma migrate deploy && npm run start
```

Neon's free tier scales compute to zero when idle and takes a few seconds to wake. A boot
that landed during that wake lost the race, `migrate deploy` exited non-zero, `&&` skipped
the server, the container exited 1, and the platform restarted it into the same failure.
A few seconds of cold start became an outage that only a manual redeploy cleared.

There were two independent crash points, and fixing either alone was not enough:

1. `prisma migrate deploy` exiting non-zero, which `&&` turned into "never start".
2. `PrismaService.onModuleInit()` calling `$connect()`. A throw there aborts the Nest
   bootstrap, so even with the migration step fixed, the process still exited.

## What changed

**`apps/api/scripts/boot.cjs`** replaces the chained start command. It retries
`prisma migrate deploy` while the failure looks like "cannot reach the database"
(P1001/P1002/P1017, `ECONNREFUSED`, `ENOTFOUND`, timeouts), with a growing delay. If the
database is still unreachable after the last attempt it starts the API anyway: the schema
is the one the last successful deploy applied, and `/api/health` answers without touching
the database, so the platform's health check passes while the database finishes waking.

Any other migration failure — a bad connection string, a conflicting migration — exits
without starting. Retrying cannot fix those, and a half-migrated schema must not take
traffic.

**`PrismaService.onModuleInit()`** retries `$connect()` five times with a growing delay and
then gives up quietly instead of throwing. Prisma connects lazily on the first query, so an
eager connect is an optimisation, never a reason to fail boot.

Both are tunable with `MIGRATE_ATTEMPTS` (default 6) and `MIGRATE_RETRY_MS` (default 3000).

## Required: change the start command

The start command lives in the Render dashboard, not in this repository, so this part is
not done by merging. In **echofreelance-api → Settings → Start Command**, replace:

```sh
npx prisma migrate deploy && npm run start
```

with:

```sh
node scripts/boot.cjs
```

Until that is changed, the new script is present but unused and the old failure can recur.

## Also worth doing

Add a connect timeout to `DATABASE_URL` so a cold start has room to finish. Prisma defaults
to five seconds, which a waking serverless instance can exceed:

```
?sslmode=require&connect_timeout=30
```

## Verified

- Database unreachable: retries, starts anyway, `/api/health` returns 200 with the database
  still down.
- Malformed connection string (P1013): refuses to start, exits non-zero.
