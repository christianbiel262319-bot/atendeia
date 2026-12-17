// Only read-only probes may be repeated. The migration and live test are separate jobs.
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DATABASE, readSnapshot, validateUrl, verifyFiles } from './migration-v3-guard.mjs';

const checks = "SELECT current_database() AS db, current_setting('transaction_read_only') AS ro," +
  " count(*)::text AS others FROM pg_catalog.pg_stat_activity" +
  " WHERE datname=current_database() AND pid<>pg_backend_pid()" +
  " AND (backend_type='client backend' OR backend_type IS NULL)";
const timeout = 90000;
const phases = new Map([
  ['schema', 'AUTORIZO-NEON-CLOUDINARY-V3-ESQUEMA-20261217'],
  ['images', 'AUTORIZO-CLOUDINARY-V3-DUAS-IMAGENS-20261217'],
]);
const owner = 'christianbiel262319-bot';
const repo = owner + '/atendeia';
const branch = 'refs/heads/test/cloudinary-real-20261031';

export function phaseAllowed(e, phase) {
  return phases.has(phase) && e.V3_APPROVAL === phases.get(phase) &&
    e.GITHUB_ACTIONS === 'true' && e.GITHUB_EVENT_NAME === 'push' &&
    e.GITHUB_ACTOR === owner && e.GITHUB_TRIGGERING_ACTOR === owner &&
    e.GITHUB_REPOSITORY === repo && e.GITHUB_REF === branch &&
    e.GITHUB_WORKFLOW_REF === repo + '/.github/workflows/cloudinary-v3-final.yml@' + branch &&
    e.GITHUB_RUN_ATTEMPT === '1' && /^[0-9a-f]{40}$/.test(e.GITHUB_SHA ?? '') &&
    e.GITHUB_WORKFLOW_SHA === e.GITHUB_SHA &&
    e.EXTERNAL_INTEGRATIONS_ENABLED === 'false' && e.ATENDEIA_RUN_CLOUDINARY_LIVE === 'false' &&
    e.ATENDEIA_RUN_MEDIA_POSTGRES_TESTS === 'false' && !e.DATABASE_URL &&
    !e.PGOPTIONS && !e.NODE_TLS_REJECT_UNAUTHORIZED && !e.ATENDEIA_MIGRATION_APPROVAL;
}

async function free(db) {
  await db.query('BEGIN READ ONLY');
  try {
    await db.query("SET LOCAL statement_timeout='5s'");
    const { rows } = await db.query(checks);
    if (rows.length !== 1 || rows[0].db !== DATABASE || rows[0].ro !== 'on' ||
        typeof rows[0].others !== 'string' || !/^(0|[1-9]\d*)$/.test(rows[0].others)) {
      throw new Error('INVALID_PROBE');
    }
    return rows[0].others === '0';
  } finally {
    await db.query('ROLLBACK');
  }
}

export async function waitForWindow(db, now = () => performance.now(), pause = sleep) {
  const deadline = now() + timeout;
  let consecutive = 0;
  while (now() < deadline) {
    consecutive = (await free(db)) ? consecutive + 1 : 0;
    if (now() >= deadline) break;
    if (consecutive === 2) return;
    await pause(Math.min(5000, deadline - now()));
  }
  throw new Error('WINDOW_BUSY');
}

async function main() {
  let stage = 'AUTHORIZATION';
  let client;
  try {
    const phase = process.argv[2];
    if (process.argv.length !== 3 || !phaseAllowed(process.env, phase)) throw new Error();
    stage = 'TARGET';
    const cfg = validateUrl(process.env.ATENDEIA_ACCEPTANCE_DATABASE_URL);
    verifyFiles(fileURLToPath(new URL('../../prisma/migrations/', import.meta.url)));
    stage = 'CONNECT';
    const {Client} = await import('pg');
    client = new Client(cfg);
    client.on('error', () => process.exit(1));
    await client.connect();
    stage = 'EXCLUSIVE_WINDOW';
    await waitForWindow(client);
    stage = 'SNAPSHOT';
    // Reject any concurrent client that appeared between probes. Require
    // seven migrations before the schema job and eight before the images job.
    await readSnapshot(client, phase === 'images');
    stage = 'DISCONNECT';
    await client.end();
    client = undefined;
    console.log('V3_READ_ONLY_WINDOW_OK');
  } catch {
    console.error('V3_STOP_' + stage);
    process.exitCode = 1;
  } finally {
    if (client) await client.end().catch(() => { process.exitCode = 1; });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main().catch(() => { process.exitCode = 1; });
}
