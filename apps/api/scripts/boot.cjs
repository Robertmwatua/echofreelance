#!/usr/bin/env node
/**
 * Production boot: apply migrations, then start the API — without ever making the port
 * wait on the database.
 *
 * History, because both mistakes are easy to repeat:
 *
 * 1. `npx prisma migrate deploy && npm run start`. A database that was briefly unreachable
 *    made migrate exit non-zero, `&&` skipped the server, the container exited 1, and the
 *    platform restarted it into the same failure. A cold start became an outage.
 * 2. Retrying the migration *before* starting. That fixed the crash loop but took 75s to
 *    bind the port with the database down, and the platform failed the deploy for not
 *    listening in time.
 *
 * So: try once, quickly. If that works — the normal case — start the API with the schema
 * already applied. If it fails because the database is unreachable, start the API straight
 * away so the port is listening and /api/health answers, and keep retrying the migration
 * behind it. If it fails for any other reason, exit: a conflicting or malformed migration
 * is not something a retry fixes, and a half-migrated schema must not take traffic.
 */
const { spawn, spawnSync } = require('node:child_process')
const path = require('node:path')

// Run from the API package whatever directory the platform invoked us in, so `prisma`
// finds prisma/schema.prisma and the start command does not depend on a Root Directory
// setting matching this file's location.
process.chdir(path.join(__dirname, '..'))

const ATTEMPTS = Number(process.env.MIGRATE_ATTEMPTS || 10)
const RETRY_MS = Number(process.env.MIGRATE_RETRY_MS || 5000)

/** Prisma's "cannot reach the database" family: transient, worth retrying. */
const UNREACHABLE = /\bP1001\b|\bP1002\b|\bP1017\b|can't reach database server|timed out|ECONNREFUSED|ENOTFOUND|EAI_AGAIN/i

// The local CLI, so a boot never waits on npx resolving a package over the network.
const PRISMA = path.join(__dirname, '..', 'node_modules', '.bin', 'prisma')
const ROOT_PRISMA = path.join(__dirname, '..', '..', '..', 'node_modules', '.bin', 'prisma')

function migrateOnce() {
  for (const bin of [PRISMA, ROOT_PRISMA, 'npx']) {
    const args = bin === 'npx' ? ['prisma', 'migrate', 'deploy'] : ['migrate', 'deploy']
    const result = spawnSync(bin, args, { encoding: 'utf8' })
    if (result.error && result.error.code === 'ENOENT') continue
    return { status: result.status, output: `${result.stdout || ''}${result.stderr || ''}` }
  }
  return { status: 1, output: 'Prisma CLI not found' }
}

function startServer() {
  console.log('[boot] Starting the API.')
  const server = spawn('node', [path.join(__dirname, '..', 'dist', 'main.js')], { stdio: 'inherit' })
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => server.kill(signal))
  server.on('exit', code => process.exit(code === null ? 1 : code))
  return server
}

async function retryBehindThePort() {
  for (let attempt = 2; attempt <= ATTEMPTS; attempt++) {
    await new Promise(resolve => setTimeout(resolve, RETRY_MS))
    const { status, output } = migrateOnce()
    if (status === 0) {
      console.log(`[boot] Migrations applied on attempt ${attempt}, after the API was already up.`)
      return
    }
    if (!UNREACHABLE.test(output)) {
      process.stdout.write(output)
      console.error('[boot] Migration failed for a reason retrying cannot fix. Check the schema.')
      return
    }
    console.warn(`[boot] Database still unreachable (attempt ${attempt}/${ATTEMPTS}).`)
  }
  console.warn('[boot] Gave up applying migrations; the API is serving on the existing schema.')
}

const first = migrateOnce()
process.stdout.write(first.output)

if (first.status === 0) {
  startServer()
} else if (UNREACHABLE.test(first.output)) {
  console.warn('[boot] Database unreachable; starting the API now and migrating behind the port.')
  startServer()
  void retryBehindThePort()
} else {
  console.error('[boot] Migration failed for a reason retrying cannot fix. Not starting.')
  process.exit(first.status || 1)
}
