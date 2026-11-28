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

**`apps/api/scripts/boot.cjs`** replaces the chained start command. It tries
`prisma migrate deploy` once, quickly. If that succeeds — the normal case — it starts the
API with the schema already applied. If it fails because the database is unreachable
(P1001/P1002/P1017, `ECONNREFUSED`, `ENOTFOUND`, timeouts) it starts the API *straight
away*, so the port is listening and `/api/health` answers, and keeps retrying the migration
behind it. Any other migration failure — a bad connection string, a conflicting migration —
exits without starting, because retrying cannot fix those and a half-migrated schema must
not take traffic.

The ordering matters and the first attempt at this got it wrong. Retrying *before* starting
fixed the crash loop but took 75 seconds to bind the port with the database down, and Render
failed the deploy for not listening in time. Never make the port wait on the database.

**`PrismaService.onModuleInit()`** attempts `$connect()` once and swallows the failure
instead of throwing. Nest aborts the whole bootstrap if it throws, so the API never
listens. Retrying there is pointless — Prisma connects lazily on the first query — and it
delays the port by however long the backoff runs.

Retries behind the port are tunable with `MIGRATE_ATTEMPTS` (default 10) and
`MIGRATE_RETRY_MS` (default 5000).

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

- Database unreachable: the port binds immediately and `/api/health` returns 200 with the
  database still down, while migrations retry in the background.
- Malformed connection string (P1013): refuses to start, exits non-zero, nothing listening.
