#!/usr/bin/env node
/**
 * Production boot: apply migrations, then start the API.
 *
 * The previous start command was `npx prisma migrate deploy && npm run start`. When the
 * database was briefly unreachable — a serverless instance waking from zero — the migrate
 * step exited non-zero, `&&` skipped the server, the container exited 1 and the platform
 * restarted it into the same failure. A few seconds of cold start became an outage that
 * only a manual redeploy cleared.
 *
 * So: retry while the failure is "cannot reach the database", and keep failing fast on a
 * real migration problem, which a retry cannot fix and which must not reach traffic.
 */
const { spawn, spawnSync } = require('node:child_process')

const ATTEMPTS = Number(process.env.MIGRATE_ATTEMPTS || 6)
const BASE_DELAY_MS = Number(process.env.MIGRATE_RETRY_MS || 3000)

/** Prisma's "can't reach database server" / "timed out" family: transient, worth retrying. */
const UNREACHABLE = /\bP1001\b|\bP1002\b|\bP1017\b|can't reach database server|timed out|ECONNREFUSED|ENOTFOUND|EAI_AGAIN/i

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function migrate() {
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    const result = spawnSync('npx', ['prisma', 'migrate', 'deploy'], { encoding: 'utf8' })
    const output = `${result.stdout || ''}${result.stderr || ''}`
    process.stdout.write(output)

    if (result.status === 0) {
      if (attempt > 1) console.log(`[boot] Migrations applied on attempt ${attempt}.`)
      return
    }
    if (!UNREACHABLE.test(output)) {
      console.error('[boot] Migration failed for a reason retrying cannot fix. Not starting.')
      process.exit(result.status || 1)
    }
    if (attempt === ATTEMPTS) {
      // The schema is almost certainly the one the last successful deploy applied, and the
      // API serves /api/health without a database, so start and let the wake finish.
      console.warn(`[boot] Database still unreachable after ${ATTEMPTS} attempts; starting anyway.`)
      return
    }
    const wait = BASE_DELAY_MS * attempt
    console.warn(`[boot] Database unreachable (attempt ${attempt}/${ATTEMPTS}); retrying in ${wait}ms.`)
    await sleep(wait)
  }
}

async function main() {
  await migrate()
  console.log('[boot] Starting the API.')
  const server = spawn('node', ['dist/main.js'], { stdio: 'inherit' })
  // Hand signals to the server so the platform's restarts and shutdowns stay clean.
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => server.kill(signal))
  server.on('exit', code => process.exit(code === null ? 1 : code))
}

main().catch(error => {
  console.error('[boot]', error)
  process.exit(1)
})
