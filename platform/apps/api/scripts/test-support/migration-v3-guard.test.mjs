// Offline regression tests. Use a recording client, never a live connection.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  validateUrl, validateInvocation, verifyHistory, verifySnapshot,
  verifyPreservation, readSnapshot, HOST, DATABASE, APPROVAL, HASHES, NEW, TABLES,
} from './migration-v3-guard.mjs';

const url = `postgresql://fake:fake@${HOST}/${DATABASE}?sslmode=require&channel_binding=require`;
const invocation = {
  GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'push',
  GITHUB_REPOSITORY: 'christianbiel262319-bot/atendeia',
  GITHUB_REF: 'refs/heads/test/cloudinary-real-20261031',
  GITHUB_ACTOR: 'christianbiel262319-bot', GITHUB_TRIGGERING_ACTOR: 'christianbiel262319-bot',
  GITHUB_RUN_ATTEMPT: '1', GITHUB_SHA: 'a'.repeat(40), ATENDEIA_MIGRATION_APPROVAL: APPROVAL,
  EXTERNAL_INTEGRATIONS_ENABLED: 'false', ATENDEIA_RUN_CLOUDINARY_LIVE: 'false',
  ATENDEIA_RUN_MEDIA_POSTGRES_TESTS: 'false',
};
const args = ['--execute-authorized'];

function history(after = false) {
  return Object.entries(HASHES).filter(([name]) => after || name !== NEW)
    .map(([migration_name, checksum]) => ({
      migration_name, checksum, finished: true, rolled_back: false, log_length: 0,
      started: 'start', completed: 'end',
      applied_steps_count: migration_name.endsWith('media_cleanup_outbox') ? 0 : 1,
    }));
}

function fixture(after = false) {
  const columns = TABLES.map(table_name => ({
    table_name, column_name: 'id', ordinal_position: 1, data_type: 'uuid', is_nullable: 'NO',
  }));
  const indexes = TABLES.map(tablename => ({
    tablename, indexname: tablename + '_pkey', indexdef: 'original', valid: true, ready: true,
  }));
  if (after) {
    for (const t of ['MediaAsset', 'MediaCleanupTask']) {
      columns.push({
        table_name: t, column_name: 'cloudinaryAssetId', ordinal_position: 2,
        data_type: 'character varying', character_maximum_length: 128, is_nullable: 'YES',
        column_default: null, is_identity: 'NO', is_generated: 'NEVER',
      });
      indexes.push({
        tablename: t, indexname: t + '_cloudinaryAssetId_key', valid: true, ready: true,
        indexdef: `CREATE UNIQUE INDEX "${t}_cloudinaryAssetId_key" ON public."${t}" USING btree ("cloudinaryAssetId")`,
      });
    }
  }
  return {
    db: DATABASE, read_only: 'on', tables: [...TABLES], other_sessions: '0',
    history: history(after), columns, indexes, constraints: [{ name: 'original_fk' }],
    media: {
      assets: '2', tasks: '0', pending: '0', linked_products: '1', matched_links: '1',
      asset_digest: 'a'.repeat(64), ...(after ? { filled_assets: '0', filled_tasks: '0' } : {}),
    },
  };
}

test('pinned direct endpoint with TLS', () => assert.equal(validateUrl(url).ssl.rejectUnauthorized, true));
for (const [name, bad] of [
  ['different host', url.replace(HOST, 'production.example.test')],
  ['different database', url.replace(DATABASE, 'neondb')],
  ['pooler', url.replace(HOST, HOST.replace('.', '-pooler.'))],
  ['alternate port', url.replace(HOST, HOST + ':1234')],
  ['TLS disabled', url.replace('require', 'disable')],
  ['TLS absent', url.replace('sslmode=require&', '')],
  ['duplicate option', url + '&sslmode=require'],
  ['unapproved option', url + '&options=-cfoo'],
  ['URL fragment', url + '#bad'],
]) test('reject ' + name, () => assert.throws(() => validateUrl(bad)));

test('accept exact invocation', () => validateInvocation(invocation, args));
for (const [key, value] of [
  ['GITHUB_REF', 'refs/heads/main'], ['GITHUB_RUN_ATTEMPT', '2'],
  ['GITHUB_ACTOR', 'other'], ['GITHUB_TRIGGERING_ACTOR', 'other'],
  ['GITHUB_REPOSITORY', 'other/repo'], ['GITHUB_EVENT_NAME', 'workflow_dispatch'],
  ['GITHUB_SHA', 'invalid'], ['ATENDEIA_MIGRATION_APPROVAL', 'wrong'],
  ['ATENDEIA_RUN_CLOUDINARY_LIVE', 'true'], ['ATENDEIA_RUN_MEDIA_POSTGRES_TESTS', 'true'],
  ['EXTERNAL_INTEGRATIONS_ENABLED', 'true'],
]) test('reject ' + key, () => assert.throws(() => validateInvocation({ ...invocation, [key]: value }, args)));
test('reject missing execution argument', () => assert.throws(() => validateInvocation(invocation, [])));

test('match seven migrations including resolved outbox', () => verifyHistory(history(), false));
test('reject changed checksum', () => {
  const h = history();
  h[0].checksum = '0'.repeat(64);
  assert.throws(() => verifyHistory(h, false));
});
test('block replay', () => assert.throws(() => verifyHistory(history(true), false)));
test('reject rollback', () => {
  const h = history();
  h[0].rolled_back = true;
  assert.throws(() => verifyHistory(h, false));
});
test('reject unfinished new migration', () => {
  const h = history(true);
  h.at(-1).finished = false;
  assert.throws(() => verifyHistory(h, true));
});

test('accept only expected structural additions and unchanged media', () => {
  verifyPreservation(fixture(), fixture(true));
});
for (const [name, edit] of [
  ['other client', s => s.other_sessions = '1'],
  ['missing client count', s => s.other_sessions = null],
  ['preexisting column', s => s.columns.push({ column_name: 'cloudinaryAssetId' })],
  ['missing table', s => s.tables.pop()],
  ['incomplete metadata', s => s.columns.pop()],
  ['changed media count', s => s.media.assets = '3'],
  ['nonempty queue', s => s.media.tasks = '1'],
  ['no product link', s => s.media.linked_products = '0'],
  ['orphan link', s => s.media.matched_links = '0'],
  ['writable transaction', s => s.read_only = 'off'],
  ['malformed media digest', s => s.media.asset_digest = 'invalid'],
  ['unexpected returned data', s => s.media.raw = 'unexpected'],
  ['old unrestricted snapshot', s => s.data = []],
]) test('preflight blocks ' + name, () => {
  const s = fixture();
  edit(s);
  assert.throws(() => verifySnapshot(s));
});

for (const [name, edit] of [
  ['media fingerprint changed', s => s.media.asset_digest = 'b'.repeat(64)],
  ['old index altered', s => s.indexes[0].indexdef = 'changed'],
  ['old column altered', s => s.columns[0].data_type = 'text'],
  ['unrelated table changed', s => s.columns.find(c => c.table_name === 'User').is_nullable = 'YES'],
  ['constraint changed', s => s.constraints[0].name = 'different'],
  ['historical migration changed', s => s.history[0].completed = 'changed'],
  ['invalid index', s => s.indexes.at(-1).valid = false],
  ['asset backfill', s => s.media.filled_assets = '1'],
  ['queue backfill', s => s.media.filled_tasks = '1'],
  ['missing new index', s => s.indexes.pop()],
  ['non-null column', s => s.columns.at(-1).is_nullable = 'NO'],
]) test('postflight blocks ' + name, () => {
  const after = fixture(true);
  edit(after);
  assert.throws(() => verifyPreservation(fixture(), after));
});

test('transactional SQL matches the reviewed candidate', () => {
  const sql = readFileSync(new URL(`../../prisma/migrations/${NEW}/migration.sql`, import.meta.url));
  assert.equal(createHash('sha256').update(sql).digest('hex'), HASHES[NEW]);
  assert.match(sql.toString(), /^BEGIN;\n/);
  assert.match(sql.toString(), /COMMIT;\n$/);
});

function recordingClient(s) {
  const queries = [];
  return {
    queries,
    async query(input) {
      const sql = input.trim().replace(/\s+/g, ' ');
      queries.push(sql);
      if (/^(BEGIN |SET LOCAL |COMMIT$|ROLLBACK$)/.test(sql)) return { rows: [] };
      if (sql.includes('current_setting(')) return { rows: [{ db: s.db, read_only: s.read_only }] };
      if (sql.includes('information_schema.tables')) return { rows: s.tables.map(table_name => ({ table_name })) };
      if (sql.includes('pg_stat_activity')) return { rows: [{ other_sessions: s.other_sessions }] };
      if (sql.includes('public._prisma_migrations')) return { rows: s.history };
      if (sql.includes('information_schema.columns')) return { rows: s.columns };
      if (sql.includes('FROM pg_index ')) return { rows: s.indexes };
      if (sql.includes('FROM pg_constraint ')) return { rows: s.constraints };
      const { filled_assets, filled_tasks, ...media } = s.media;
      if (sql.startsWith('WITH links AS')) return { rows: [media] };
      if (sql.includes('AS filled_assets')) return { rows: [{ filled_assets, filled_tasks }] };
      throw new Error('Unexpected query');
    },
  };
}

for (const after of [false, true]) {
  test('query scope ' + (after ? 'after' : 'before') + ' migration', async () => {
    const s = fixture(after);
    const db = recordingClient(s);
    const result = await readSnapshot(db, after);
    assert.deepEqual(result, s);
    const sql = db.queries.join('\n');
    assert.equal(db.queries[0], 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    assert.equal(db.queries.at(-1), 'COMMIT');
    assert.equal(db.queries.length, after ? 15 : 14);
    assert.doesNotMatch(sql, /\b(?:to_jsonb|row_to_json|json_agg)\s*\(|(?:SELECT |\.)\*|\b(?:UPDATE|INSERT|DELETE|ALTER|DROP|TRUNCATE)\b/i);
    assert.doesNotMatch(sql, /MfaSecret|PasswordResetToken|TenantSecret|RefreshSession|secureUrl|createdByUserId|password|\btoken\b/i);
    const relations = [...sql.matchAll(/\b(?:FROM|JOIN)\s+([\w."]+)/gi)].map(m => m[1]);
    assert.deepEqual(new Set(relations), new Set([
      'information_schema.tables', 'pg_stat_activity', 'public._prisma_migrations',
      'information_schema.columns', 'pg_index', 'pg_class', 'pg_namespace', 'pg_constraint',
      'links', 'public."MediaAsset"', 'public."MediaCleanupTask"', 'public."Product"',
    ]));
    const aggregate = db.queries.find(q => q.startsWith('WITH links AS'));
    assert.ok(aggregate.includes('SELECT "imageAssetId", count(*) AS uses_count FROM public."Product" WHERE "imageAssetId" IS NOT NULL GROUP BY "imageAssetId"'));
    const fields = [...aggregate.matchAll(/a\."(\w+)"/g)].map(m => m[1]);
    assert.deepEqual([...new Set(fields)], ['id', 'tenantId', 'publicId', 'resourceType', 'format', 'bytes', 'width', 'height', 'createdAt', 'updatedAt']);
    assert.equal(sql.includes('"cloudinaryAssetId"'), after);
  });
}

for (const [name, change] of [
  ['wrong database', s => s.db = 'other'],
  ['write access', s => s.read_only = 'off'],
  ['schema mismatch', s => s.tables.pop()],
  ['concurrent session', s => s.other_sessions = '1'],
  ['history mismatch', s => s.history.pop()],
]) test('roll back before reading media on ' + name, async () => {
  const s = fixture();
  change(s);
  const db = recordingClient(s);
  await assert.rejects(readSnapshot(db));
  assert.equal(db.queries.at(-1), 'ROLLBACK');
  assert.ok(db.queries.every(sql => !sql.includes('public."Media')));
});

test('an invalid invocation exits before connecting and has no sensitive output', () => {
  const path = fileURLToPath(new URL('./migration-v3-guard.mjs', import.meta.url));
  const proc = spawnSync(process.execPath, [path], { encoding: 'utf8', env: { ATENDEIA_ACCEPTANCE_DATABASE_URL: 'fake-sentinel' } });
  assert.equal(proc.status, 1);
  assert.equal(proc.stdout, '');
  assert.deepEqual(JSON.parse(proc.stderr), {
    status: 'blocked_or_inconclusive', stage: 'authorization', mutationAttempted: false, automaticRetry: false,
  });
});
