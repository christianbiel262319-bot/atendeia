// Diagnostic only. The original guard's CLI is never called.
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { validateUrl, verifyFiles, readSnapshot, TABLES, DATABASE } from './migration-v3-guard.mjs';

const OWNER = 'christianbiel262319-bot';
const BRANCH = 'refs/heads/test/cloudinary-real-20261031';
const INVOCATION = {
  GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: OWNER + '/atendeia',
  GITHUB_ACTOR: OWNER, GITHUB_TRIGGERING_ACTOR: OWNER, GITHUB_REF: BRANCH,
  GITHUB_EVENT_NAME: 'push', GITHUB_RUN_ATTEMPT: '1',
  GITHUB_WORKFLOW_REF: OWNER + '/atendeia/.github/workflows/neon-v3-readonly.yml@' + BRANCH,
  ATENDEIA_DIAGNOSTIC: 'DIAGNOSTICO-NEON-V3-SOMENTE-LEITURA-20261217',
  EXTERNAL_INTEGRATIONS_ENABLED: 'false', ATENDEIA_RUN_CLOUDINARY_LIVE: 'false',
  ATENDEIA_RUN_MEDIA_POSTGRES_TESTS: 'false',
};

// Exact byte sequence from readSnapshot(client, false) at d923e56.
// Only these 13 statements reach the server, followed by ROLLBACK.
const EXPECTED = [
  ['BEGIN_RO', '884b307eaf68c26c0ee2c95bfebc014c633d0d00e03a5e60391e7b2efc4dcd48'],
  ['STATEMENT_TIMEOUT', '0016fe18ad9c31fc647a2152da49ca88f23a60799e03f02549063dbf97124403'],
  ['LOCK_TIMEOUT', '7596f02d47ffbe91c986fc1c3b0e2032254efa50443bebcf654842bc902a1957'],
  ['TIMEZONE', 'b4e4a455b9409cf87d44fc23645af2078d1b93c3f07d459eac28b1bdbd892dd1'],
  ['SEARCH_PATH', '6bc74e2fdc5c7c37f6f14ff100ed31c9894958c88459db5f6930b70bed072eb6'],
  ['IDENTITY', '56ec5f3c5b170fb99478d348e51f03787f05230952fa4a80b0e99e7a4ba75e4a'],
  ['TABLES', '4a181945e37ea4f08cdfc392f795fb5bf8773e30208883d00c1e23bd309c1552'],
  ['SESSIONS', 'def054dcb55d6cd49b7fe5cb8f539b54ec3202da4dc4a7baea4dad02fcb38b56'],
  ['HISTORY', '5b8d7e8be1f449aee0b48ac9949c0d1c9a5b07fbfe9aa172e8f21eb380bf601b'],
  ['COLUMNS', 'f6e0afae5e86c5a93f35c603c36b7063220f024d0a0d208c057285a999cd1e0d'],
  ['INDEXES', 'e559493b777645952c0f0e316ad2eaadb80df09d24f7b86f2fc4e3b2bb6dbb28'],
  ['CONSTRAINTS', '583701c1d69bdf413e9f4c4c71199f8bb1382845e82f051a05a3a306d83aed7a'],
  ['MEDIA', '77e3805d9fe2283908d41317f12fa528b18a575434df9546308ced4b6970a833'],
];

const FIXED = new Set([
  'INVOCATION', 'MISSING_URL', 'URL_FORMAT', 'URL_TARGET', 'URL_OPTIONS', 'URL_TLS_REQUIRED',
  'MIGRATION_DIRECTORY_SET', 'MIGRATION_FILE_CHECKSUM', 'DRIVER_EXPORT', 'SQL_SCOPE',
  'WRONG_DATABASE', 'NOT_READ_ONLY', 'TABLE_SET', 'OTHER_SESSIONS', 'SESSION_RESULT',
  'HISTORY_SET', 'HISTORY_CHECKSUM_OR_STATUS', 'SCHEMA_COVERAGE', 'UNEXPECTED_V3_SCHEMA',
  'MEDIA_SCOPE', 'MEDIA_DIGEST', 'MEDIA_BASELINE_CHANGED', 'TARGET_OR_CONCURRENCY',
  'ASSET_COUNT', 'QUEUE_NOT_EMPTY', 'PRODUCT_LINKS', 'BAD_RESULT', 'UNEXPECTED_CLIENT_EVENT',
]);
const CATEGORIES = new Map([
  ['MODULE_MISSING', ['ERR_MODULE_NOT_FOUND', 'MODULE_NOT_FOUND']],
  ['DNS', ['EAI_AGAIN', 'ENOTFOUND']], ['NETWORK', ['ECONNREFUSED','ENETUNREACH','EHOSTUNREACH']],
  ['DISCONNECTED', ['ECONNRESET','EPIPE','08003','08006','57P01']],
  ['TIMEOUT', ['ETIMEDOUT','ERR_TLS_HANDSHAKE_TIMEOUT']],
  ['TLS', ['ERR_TLS_CERT_ALTNAME_INVALID','UNABLE_TO_VERIFY_LEAF_SIGNATURE','CERT_HAS_EXPIRED',
    'SELF_SIGNED_CERT_IN_CHAIN','DEPTH_ZERO_SELF_SIGNED_CERT','UNABLE_TO_GET_ISSUER_CERT_LOCALLY']],
  ['AUTH', ['28P01','28000']], ['DB_UNKNOWN', ['3D000']], ['CAPACITY', ['53300','57P03']],
  ['PRIVILEGE', ['42501']], ['QUERY_CANCELLED', ['57014']], ['LOCK', ['55P03']],
  ['SQL_SHAPE', ['42703','42P01','42883','42601','42804']], ['READ_ONLY_VIOLATION', ['25006']],
]);
function reason(err) {
  for (const [label, codes] of CATEGORIES) if (codes.includes(err?.code)) return label;
  if (FIXED.has(err?.message)) return err.message;
  if (['timeout expired','Connection terminated due to connection timeout'].includes(err?.message)) return 'TIMEOUT';
  if (err?.message === 'Connection terminated unexpectedly') return 'DISCONNECTED';
  return 'UNCLASSIFIED';
}
function check(value, code) { if (!value) throw new Error(code); }
function checkResult(stage, rows) {
  check(Array.isArray(rows), 'BAD_RESULT');
  if (stage === 'IDENTITY') {
    check(rows.length === 1 && rows[0]?.db === DATABASE, 'WRONG_DATABASE');
    check(rows[0].read_only === 'on', 'NOT_READ_ONLY');
  }
  if (stage === 'SESSIONS') {
    check(rows.length === 1 && /^(0|[1-9]\d*)$/.test(rows[0]?.other_sessions)
      && typeof rows[0]?.other_sessions === 'string', 'SESSION_RESULT');
    check(rows[0].other_sessions === '0', 'OTHER_SESSIONS');
  }
  if (stage === 'COLUMNS') {
    const names = new Set(rows.map(r => r.table_name));
    check(TABLES.every(name => names.has(name)), 'SCHEMA_COVERAGE');
    check(!rows.some(c => c.column_name === 'cloudinaryAssetId'), 'UNEXPECTED_V3_SCHEMA');
  }
  if (stage === 'INDEXES') {
    check(!rows.some(i => ['MediaAsset_cloudinaryAssetId_key','MediaCleanupTask_cloudinaryAssetId_key']
      .includes(i.indexname)), 'UNEXPECTED_V3_SCHEMA');
  }
  if (stage === 'MEDIA') {
    check(rows.length === 1, 'BAD_RESULT');
    const [m] = rows;
    check(m.assets === '2', 'ASSET_COUNT');
    check(m.tasks === '0' && m.pending === '0', 'QUEUE_NOT_EMPTY');
    check(m.linked_products === '1' && m.matched_links === '1', 'PRODUCT_LINKS');
  }
}

// ReadSnapshot requests COMMIT on success. Consume it locally; only the
// outer finally can terminate the transaction, always with ROLLBACK.
export function readOnlyAdapter(client, track) {
  let index = 0;
  let done = false;
  return {
    async query(sql, params = []) {
      if (sql === 'ROLLBACK' && params.length === 0) return {rows: []};
      check(!done && typeof sql === 'string' && Array.isArray(params) && !params.length, 'SQL_SCOPE');
      if (index === EXPECTED.length && sql === 'COMMIT') {
        done = true;
        return {rows: []};
      }
      const pair = EXPECTED[index];
      check(pair && createHash('sha256').update(sql).digest('hex') === pair[1], 'SQL_SCOPE');
      track(pair[0]);
      const result = await client.query(sql);
      checkResult(pair[0], result.rows);
      index++;
      return result;
    },
    complete: () => done && index === EXPECTED.length,
  };
}

export async function diagnose(env, args, load = () => import('pg')) {
  let stage = 'AUTHORIZATION', client, connected = false, asyncFailure = false;
  let failure, cleanup = 'OK';
  try {
    check(args.length === 1 && args[0] === '--read-only' && process.versions.node.split('.')[0] === '24'
      && Object.entries(INVOCATION).every(([key, value]) => env[key] === value)
      && /^[0-9a-f]{40}$/.test(env.GITHUB_SHA || '') && env.GITHUB_SHA === env.GITHUB_WORKFLOW_SHA
      && !env.ATENDEIA_MIGRATION_APPROVAL && !env.DATABASE_URL && !env.PGOPTIONS
      && !env.NODE_TLS_REJECT_UNAUTHORIZED && !env.NODE_PG_FORCE_NATIVE, 'INVOCATION');
    stage = 'TARGET';
    check(env.ATENDEIA_ACCEPTANCE_DATABASE_URL, 'MISSING_URL');
    const config = validateUrl(env.ATENDEIA_ACCEPTANCE_DATABASE_URL);
    stage = 'FILES';
    verifyFiles(fileURLToPath(new URL('../../prisma/migrations/', import.meta.url)));
    stage = 'DRIVER_LOAD';
    const { Client } = await load();
    check(typeof Client === 'function', 'DRIVER_EXPORT');
    stage = 'CLIENT_INIT';
    client = new Client(config);
    client.on('error', () => { asyncFailure = true; });
    stage = 'CONNECT';
    await client.connect();
    connected = true;
    const adapter = readOnlyAdapter(client, next => {
      check(!asyncFailure, 'UNEXPECTED_CLIENT_EVENT');
      stage = next;
    });
    await readSnapshot(adapter, false);
    check(adapter.complete(), 'SQL_SCOPE');
  } catch (error) {
    failure = reason(error);
  } finally {
    if (connected) {
      try { await client.query('ROLLBACK'); }
      catch (error) {
        cleanup = 'ROLLBACK_FAILED';
        if (!failure) { stage = 'ROLLBACK'; failure = reason(error); }
      }
    }
    if (client) {
      try { await client.end(); }
      catch (error) {
        cleanup = cleanup === 'OK' ? 'CLOSE_FAILED' : 'BOTH_FAILED';
        if (!failure) { stage = 'CLOSE'; failure = reason(error); }
      }
    }
  }
  if (asyncFailure && !failure) failure = 'UNEXPECTED_CLIENT_EVENT';
  return { status: failure ? 'BLOCKED' : 'READ_ONLY_OK', stage: failure ? stage : 'DONE',
    reason: failure || 'OK', cleanup, mutationAttempted: false, automaticRetry: false };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // Never propagate exceptions from the provider into Actions logs.
  const stop = () => { process.exitCode = 1; };
  process.on('uncaughtException', () => process.exit(1));
  process.on('unhandledRejection', () => process.exit(1));
  try {
    const report = await diagnose(process.env, process.argv.slice(2));
    process.stdout.write(JSON.stringify(report) + '\n');
    if (report.status !== 'READ_ONLY_OK') stop();
  } catch { stop(); }
}
