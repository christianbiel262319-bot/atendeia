import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { HOST, DATABASE, NEW, TABLES, HASHES } from './migration-v3-guard.mjs';
import { diagnose, readOnlyAdapter } from './neon-v3-readonly.mjs';

const secret = 'SENTINEL_PRIVATE';
const dsn = 'postgresql://mock:' + secret + '@' + HOST + '/' + DATABASE + '?sslmode=require&channel_binding=require';
const repo = 'christianbiel262319-bot/atendeia';
const ref = 'refs/heads/test/cloudinary-real-20261031';
const env = {
  GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: repo, GITHUB_REF: ref,
  GITHUB_ACTOR: 'christianbiel262319-bot', GITHUB_TRIGGERING_ACTOR: 'christianbiel262319-bot',
  GITHUB_EVENT_NAME: 'push', GITHUB_RUN_ATTEMPT: '1', GITHUB_SHA: 'b'.repeat(40),
  GITHUB_WORKFLOW_SHA: 'b'.repeat(40), GITHUB_WORKFLOW_REF: repo + '/.github/workflows/neon-v3-readonly.yml@' + ref,
  ATENDEIA_DIAGNOSTIC: 'DIAGNOSTICO-NEON-V3-SOMENTE-LEITURA-20261217',
  EXTERNAL_INTEGRATIONS_ENABLED: 'false', ATENDEIA_RUN_CLOUDINARY_LIVE: 'false',
  ATENDEIA_RUN_MEDIA_POSTGRES_TESTS: 'false', ATENDEIA_ACCEPTANCE_DATABASE_URL: dsn,
};
const stages = ['BEGIN_RO','STATEMENT_TIMEOUT','LOCK_TIMEOUT','TIMEZONE','SEARCH_PATH','IDENTITY',
  'TABLES','SESSIONS','HISTORY','COLUMNS','INDEXES','CONSTRAINTS','MEDIA','ROLLBACK'];
const fakeError = code => Object.assign(new Error('raw private details ' + dsn), {code, detail: secret});
function fixture() {
  return {
    IDENTITY: [{db: DATABASE, read_only:'on'}], TABLES: TABLES.map(table_name => ({table_name})),
    SESSIONS: [{other_sessions:'0'}],
    HISTORY: Object.entries(HASHES).filter(([n]) => n !== NEW).map(([migration_name,checksum]) => ({
      migration_name, checksum, log_length:0, finished:true, rolled_back:false,
      applied_steps_count:migration_name.includes('outbox') ? 0 : 1,
    })),
    COLUMNS: TABLES.map(table_name => ({table_name,column_name:'id'})),
    INDEXES: [{indexname:'existing'}], CONSTRAINTS: [{name:'existing'}],
    MEDIA: [{assets:'2',tasks:'0',pending:'0',linked_products:'1',matched_links:'1',asset_digest:'f'.repeat(64)}],
  };
}
async function simulate({changes={}, args=['--read-only'], edit, fail={}, emitted, noClient=false}={}) {
  const data = fixture();
  edit?.(data);
  const calls = [], sql = [];
  function record(stage) {
    calls.push(stage);
    if (Object.hasOwn(fail,stage)) throw fakeError(fail[stage]);
  }
  let config;
  class Client {
    constructor(c) { record('CLIENT_INIT'); config = c; }
    on(event,handler) { assert.equal(event,'error'); this.handler = handler; }
    async connect() { record('CONNECT'); }
    async query(query) {
      const stage = query === 'ROLLBACK' ? 'ROLLBACK' : stages[sql.length];
      sql.push(query);
      record(stage);
      if (emitted === stage) this.handler(fakeError('ECONNRESET'));
      return {rows: data[stage] ?? []};
    }
    async end() { record('CLOSE'); }
  }
  const result = await diagnose({...env,...changes}, args, async () => {
    record('DRIVER_LOAD');
    return noClient ? {} : { Client };
  });
  assert.equal(result.mutationAttempted, false);
  assert.equal(result.automaticRetry, false);
  assert.doesNotMatch(JSON.stringify(result), /SENTINEL|postgres:|postgresql:|neon\.tech|raw private|f{64}/i);
  if (sql.length) {
    assert.equal(sql.at(-1), 'ROLLBACK');
    assert.equal(sql.filter(q=>q==='ROLLBACK').length,1);
    assert.doesNotMatch(sql.join('\n'), /\b(?:COMMIT|INSERT|UPDATE|DELETE|DROP|ALTER|GRANT|TRUNCATE|CREATE|COPY|CALL|DO)\b|;|secureUrl|createdByUserId|MfaSecret|TenantSecret|RefreshSession/i);
  }
  assert.ok(calls.filter(c=>c==='CONNECT').length <= 1);
  return {result,calls,sql,config};
}
function blocked(r, stage, reason) {
  assert.equal(r.status,'BLOCKED');
  assert.equal(r.stage,stage);
  assert.equal(r.reason,reason);
}
test('unchanged guard and pinned read-only query order, no real driver', async () => {
  assert.equal(createHash('sha256').update(readFileSync(new URL('./migration-v3-guard.mjs',import.meta.url))).digest('hex'),
    '69deb81ebbe117a6385810dce5e654d444f4f5f3c8e3ed86530a4963595ef6ac');
  const {result,calls,sql,config}=await simulate();
  assert.deepEqual(result,{status:'READ_ONLY_OK',stage:'DONE',reason:'OK',cleanup:'OK',mutationAttempted:false,automaticRetry:false});
  assert.deepEqual(calls,['DRIVER_LOAD','CLIENT_INIT','CONNECT',...stages,'CLOSE']);
  assert.equal(sql[0],'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  assert.match(sql[5], /transaction_read_only/);
  assert.match(sql[12], /WITH links AS/);
  assert.equal(config.ssl.rejectUnauthorized,true);
  assert.equal(config.enableChannelBinding,true);
  assert.equal(config.host,HOST);
  assert.equal(config.database,DATABASE);
});
for (const key of Object.keys(env).filter(k=>k!=='ATENDEIA_ACCEPTANCE_DATABASE_URL')) {
  test('reject changed ' + key, async () => {
    const {result,calls}=await simulate({changes:{[key]:'invalid'}});
    blocked(result,'AUTHORIZATION','INVOCATION'); assert.deepEqual(calls,[]);
  });
}
for (const key of ['ATENDEIA_MIGRATION_APPROVAL','PGOPTIONS','DATABASE_URL','NODE_TLS_REJECT_UNAUTHORIZED','NODE_PG_FORCE_NATIVE']) {
  test('reject inherited ' + key, async () => {
    const {result,calls}=await simulate({changes:{[key]:'1'}});
    blocked(result,'AUTHORIZATION','INVOCATION'); assert.deepEqual(calls,[]);
  });
}
for (const args of [[],['--execute-authorized'],['--read-only','--extra']]) test('reject args '+args.join(' '),async ()=>{
  const {result,calls}=await simulate({args});
  blocked(result,'AUTHORIZATION','INVOCATION'); assert.deepEqual(calls,[]);
});
for (const [label,url,reason] of [
  ['missing','','MISSING_URL'],['malformed','fake','URL_FORMAT'],
  ['different database',dsn.replace(DATABASE,'neondb'),'URL_TARGET'],
  ['different host',dsn.replace(HOST,'example.invalid'),'URL_TARGET'],
  ['pooler',dsn.replace(HOST,HOST.replace('.','-pooler.')),'URL_TARGET'],
  ['no SSL',dsn.split('?')[0],'URL_TLS_REQUIRED'],['downgrade',dsn.replace('require','disable'),'URL_OPTIONS'],
  ['extra parameter',dsn+'&options=x','URL_OPTIONS'],['duplicate TLS',dsn+'&sslmode=require','URL_OPTIONS'],
]) test('deny target '+label,async()=>{
  const {result,calls}=await simulate({changes:{ATENDEIA_ACCEPTANCE_DATABASE_URL:url}});
  blocked(result,'TARGET',reason); assert.deepEqual(calls,[]);
});
for (const stage of ['DRIVER_LOAD','CLIENT_INIT','CONNECT',...stages,'CLOSE']) {
  test('localize and redact '+stage,async()=>{
    const {result}=await simulate({fail:{[stage]:secret}});
    blocked(result,stage,'UNCLASSIFIED');
  });
}
for (const [code,label] of Object.entries({
  ERR_MODULE_NOT_FOUND:'MODULE_MISSING',ENOTFOUND:'DNS',ECONNREFUSED:'NETWORK', ECONNRESET:'DISCONNECTED',
  ETIMEDOUT:'TIMEOUT',CERT_HAS_EXPIRED:'TLS',ERR_TLS_CERT_ALTNAME_INVALID:'TLS','28P01':'AUTH',
  '3D000':'DB_UNKNOWN','53300':'CAPACITY','42501':'PRIVILEGE','57014':'QUERY_CANCELLED',
  '55P03':'LOCK','42703':'SQL_SHAPE','25006':'READ_ONLY_VIOLATION',
})) test('safe classification '+label,async()=>{
  const stage = code==='ERR_MODULE_NOT_FOUND'?'DRIVER_LOAD':(['42501','57014','55P03','42703','25006'].includes(code)?'MEDIA':'CONNECT');
  const {result}=await simulate({fail:{[stage]:code}});
  blocked(result,stage,label);
});
for (const [stage,reason,edit] of [
  ['IDENTITY','WRONG_DATABASE',d=>d.IDENTITY[0].db='other'],
  ['IDENTITY','NOT_READ_ONLY',d=>d.IDENTITY[0].read_only='off'],
  ['TABLES','TABLE_SET',d=>d.TABLES.pop()],
  ['SESSIONS','OTHER_SESSIONS',d=>d.SESSIONS[0].other_sessions='1'],
  ['SESSIONS','SESSION_RESULT',d=>d.SESSIONS.pop()],
  ['HISTORY','HISTORY_SET',d=>d.HISTORY.push({migration_name:NEW})],
  ['HISTORY','HISTORY_CHECKSUM_OR_STATUS',d=>d.HISTORY[1].checksum='bad'],
  ['HISTORY','HISTORY_CHECKSUM_OR_STATUS',d=>d.HISTORY[0].finished=false],
  ['COLUMNS','SCHEMA_COVERAGE',d=>d.COLUMNS.pop()],
  ['COLUMNS','UNEXPECTED_V3_SCHEMA',d=>d.COLUMNS[0].column_name='cloudinaryAssetId'],
  ['INDEXES','UNEXPECTED_V3_SCHEMA',d=>d.INDEXES[0].indexname='MediaCleanupTask_cloudinaryAssetId_key'],
  ['MEDIA','ASSET_COUNT',d=>d.MEDIA[0].assets='1'],
  ['MEDIA','QUEUE_NOT_EMPTY',d=>d.MEDIA[0].tasks='1'],
  ['MEDIA','PRODUCT_LINKS',d=>d.MEDIA[0].matched_links='0'],
  ['MEDIA','MEDIA_SCOPE',d=>d.MEDIA[0].extra=secret],
  ['MEDIA','MEDIA_DIGEST',d=>d.MEDIA[0].asset_digest=secret],
]) test('reject '+stage+' '+reason,async()=>{
  const {result,calls}=await simulate({edit});
  blocked(result,stage,reason);
  if(stage!=='MEDIA') assert.ok(!calls.includes('MEDIA'));
});
test('missing named driver export',async()=>blocked((await simulate({noClient:true})).result,'DRIVER_LOAD','DRIVER_EXPORT'));
test('client error event suppressed and fails closed', async()=>{
  const {result}=await simulate({emitted:'INDEXES'});
  blocked(result,'INDEXES','UNEXPECTED_CLIENT_EVENT');
});
test('preserve original error on rollback and close failure', async()=>{
  const {result}=await simulate({fail:{TABLES:'42501',ROLLBACK:'EPIPE',CLOSE:'EPIPE'}});
  blocked(result,'TABLES','PRIVILEGE'); assert.equal(result.cleanup,'BOTH_FAILED');
});
test('SQL adapter blocks changes and out of order queries before forwarding', async()=>{
  let count=0;
  const adapter=readOnlyAdapter({query:async()=>{count++;return {rows:[]};}},()=>{});
  for(const q of ['COMMIT','SELECT 1','DELETE FROM x','BEGIN READ WRITE','BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY; SELECT 1']) {
    await assert.rejects(adapter.query(q),/SQL_SCOPE/);
  }
  const begin='BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY';
  await assert.rejects(adapter.query(begin,['x']),/SQL_SCOPE/);
  await adapter.query(begin);
  await assert.rejects(adapter.query(begin),/SQL_SCOPE/);
  assert.equal(count,1); assert.equal(adapter.complete(),false);
});
test('plain CLI invocation cannot start, stderr empty',()=>{
  const proc=spawnSync(process.execPath,[fileURLToPath(new URL('./neon-v3-readonly.mjs',import.meta.url)),'--read-only'],
    {env:{ATENDEIA_ACCEPTANCE_DATABASE_URL:secret},encoding:'utf8'});
  assert.equal(proc.status,1); assert.equal(proc.stderr,'');
  blocked(JSON.parse(proc.stdout),'AUTHORIZATION','INVOCATION');
});
