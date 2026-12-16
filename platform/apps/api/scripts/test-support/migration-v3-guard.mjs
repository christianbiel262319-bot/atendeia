// Run only in the gated workflow with a separate approval commit.
// TABLES is the expected catalog, never a list of relations to scan.
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';

export const BASE = 'cf4ec9f627dca00348aebb820a39e06628a9f351';
export const HOST = 'ep-aged-sea-afmt0kin.c-2.us-west-2.aws.neon.tech';
export const DATABASE = 'atendeia_homologacao';
export const NEW = '20261214170000_cloudinary_immutable_identity';
export const APPROVAL = 'AUTORIZO-MIGRACAO-NEON-CLOUDINARY-V3-20261215';
export const HASHES = Object.freeze({
  '20260817010000_init': 'a1229a07ef23c8971c5bb79028bc8bc49b4cbf67ecb01453c6f97a14e461c3d1',
  '20260819090000_auth_lifecycle': '0372106adefc7175899a91f076d2f82e2c0b28bfb4f8c91e14bc2a1366639626',
  '20260819100000_tenant_relational_guards': '6a6e002f1e42d8c3c91abbd5f4975f0bb567865d25d92eaea3d040e3b2a76af8',
  '20260819110000_crm_knowledge_expansion': 'b0786c818a3d728ca38c22fbd94830048a60d8f3c4e48fa3f8912606e34e1502',
  '20260823090000_platform_membership': '187db38c2f6cb55504e79186f377f83e9e400bf97bdebaeadf9ec13bd2fab735',
  '20260906201000_publish_definitive_billing_plans': '246245e25545b740c8c77f2056d3de8c7c4843ad0f60f921a3df51d32020422c',
  '20261031180000_media_cleanup_outbox': '02c72b464ff915bb60e77179531735507772fd5f73aa5456ae36b7cb0c0b1f09',
  [NEW]: '09f0a1530c8fb36d0e6feefe11a86ad74de82fe3c885b4c2032b5516004cd240',
});
export const TABLES = Object.freeze(['AiConfiguration','AuditLog','BillingWebhookEvent','BusinessHour','BusinessHourException','CompanyProfile','Contact','ContactNote','Conversation','EmailVerificationToken','Faq','MediaAsset','MediaCleanupTask','Membership','Message','MfaSecret','PasswordResetToken','Payment','Plan','PlatformAuditLog','PlatformMembership','Product','RefreshSession','Service','Subscription','TeamInvitation','Tenant','TenantSecret','User','WebhookEvent','WhatsAppConnection','_prisma_migrations'].sort());
const MEDIA = ['MediaAsset','MediaCleanupTask'];
const INDEXES = MEDIA.map(t => `${t}_cloudinaryAssetId_key`);
const same = (a,b) => JSON.stringify(a) === JSON.stringify(b);
function check(ok, name) { if (!ok) throw new Error(name); }
const sha = data => createHash('sha256').update(data).digest('hex');
const sorted = xs => [...xs].sort();
// No row projection is derived from TABLES. The only product field used is
// the image foreign key, aggregated by asset. No row values leave PostgreSQL.
// An empty cleanup queue is required on both sides, so counts suffice for it.
const MEDIA_SUMMARY_SQL = `
  WITH links AS (
    SELECT "imageAssetId", count(*) AS uses_count
    FROM public."Product"
    WHERE "imageAssetId" IS NOT NULL
    GROUP BY "imageAssetId"
  )
  SELECT count(*) AS assets,
    (SELECT count(*) FROM public."MediaCleanupTask") AS tasks,
    (SELECT count(*) FROM public."MediaCleanupTask" WHERE "completedAt" IS NULL) AS pending,
    (SELECT coalesce(sum(uses_count), 0)::text FROM links) AS linked_products,
    coalesce(sum(links.uses_count), 0)::text AS matched_links,
    encode(sha256(convert_to(
      coalesce(jsonb_agg(jsonb_build_array(
        a."id", a."tenantId", a."publicId", a."resourceType", a."format",
        a."bytes", a."width", a."height", a."createdAt", a."updatedAt",
        coalesce(links.uses_count, 0)
      ) ORDER BY a."id"), '[]'::jsonb)::text, 'UTF8'
    )), 'hex') AS asset_digest
  FROM public."MediaAsset" AS a
  LEFT JOIN links ON links."imageAssetId" = a."id"`;

const MEDIA_FIELDS = Object.freeze([
  'assets', 'tasks', 'pending', 'linked_products', 'matched_links', 'asset_digest'
]);
function verifyMedia(media, after) {
  const fields = after ? [...MEDIA_FIELDS, 'filled_assets', 'filled_tasks'] : MEDIA_FIELDS;
  check(media && same(sorted(Object.keys(media)), sorted(fields)), 'MEDIA_SCOPE');
  check(typeof media.asset_digest === 'string' && /^[a-f0-9]{64}$/.test(media.asset_digest), 'MEDIA_DIGEST');
  check(media.assets === '2' && media.tasks === '0' && media.pending === '0'
    && media.linked_products === '1' && media.matched_links === '1', 'MEDIA_BASELINE_CHANGED');
  if (after) check(media.filled_assets === '0' && media.filled_tasks === '0', 'UNEXPECTED_BACKFILL');
}

export function validateUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { throw new Error('URL_FORMAT'); }
  check(['postgres:', 'postgresql:'].includes(u.protocol) && u.hostname === HOST && ['', '5432'].includes(u.port) && u.pathname === '/'+DATABASE && !!u.username && !!u.password && !u.hash, 'URL_TARGET');
  const allow = {sslmode:['require','verify-ca','verify-full'],channel_binding:['prefer','require'],schema:['public']};
  for (const [k,v] of u.searchParams) check(Object.hasOwn(allow,k) && allow[k].includes(v) && u.searchParams.getAll(k).length === 1,'URL_OPTIONS');
  check(u.searchParams.has('sslmode'),'URL_TLS_REQUIRED');
  return {host:HOST,port:5432,database:DATABASE,user:decodeURIComponent(u.username),password:decodeURIComponent(u.password),ssl:{rejectUnauthorized:true},enableChannelBinding:true,connectionTimeoutMillis:15000,application_name:'atendeia-v3-migration-audit'};
}
export function validateInvocation(e,args) {
  check(same(args,['--execute-authorized']) && e.GITHUB_ACTIONS==='true' && e.GITHUB_EVENT_NAME==='push' && e.GITHUB_REPOSITORY==='christianbiel262319-bot/atendeia' && e.GITHUB_REF==='refs/heads/test/cloudinary-real-20261031' && e.GITHUB_ACTOR==='christianbiel262319-bot' && e.GITHUB_TRIGGERING_ACTOR==='christianbiel262319-bot' && e.GITHUB_RUN_ATTEMPT==='1' && /^[a-f0-9]{40}$/.test(e.GITHUB_SHA??'') && e.ATENDEIA_MIGRATION_APPROVAL===APPROVAL && e.EXTERNAL_INTEGRATIONS_ENABLED==='false'
    && e.ATENDEIA_RUN_CLOUDINARY_LIVE==='false' && e.ATENDEIA_RUN_MEDIA_POSTGRES_TESTS==='false','INVOCATION');
}
export function verifyFiles(root) {
  const dirs=readdirSync(root,{withFileTypes:true}).filter(x=>x.isDirectory()).map(x=>x.name);
  check(same(sorted(dirs),sorted(Object.keys(HASHES))),'MIGRATION_DIRECTORY_SET');
  for (const [n,h] of Object.entries(HASHES)) check(sha(readFileSync(resolve(root,n,'migration.sql')))===h,'MIGRATION_FILE_CHECKSUM');
}
export function verifyHistory(rows,after) {
  const names=Object.keys(HASHES).filter(n=>after||n!==NEW);
  check(rows.length===names.length && same(sorted(rows.map(r=>r.migration_name)),sorted(names)),'HISTORY_SET');
  for(const r of rows) check(r.checksum===HASHES[r.migration_name] && r.finished===true && r.rolled_back===false && r.log_length===0 && (r.migration_name!==NEW||Number(r.applied_steps_count)===1),'HISTORY_CHECKSUM_OR_STATUS');
}
function newColumns(s) {return s.columns.filter(c=>c.column_name==='cloudinaryAssetId');}
function newIndexes(s) {return s.indexes.filter(i=>INDEXES.includes(i.indexname));}
function baselineColumns(s) {return s.columns.filter(c=>c.column_name!=='cloudinaryAssetId');}
function baselineIndexes(s) {return s.indexes.filter(i=>!INDEXES.includes(i.indexname));}
export function verifySnapshot(s,after=false) {
  check(s.db===DATABASE && s.read_only==='on' && same(s.tables,TABLES) && s.other_sessions==='0','TARGET_OR_CONCURRENCY');
  verifyHistory(s.history, after);
  check(!Object.hasOwn(s, 'data'), 'UNSCOPED_SNAPSHOT');
  check(same(sorted(new Set(s.columns.map(c => c.table_name).filter(name => TABLES.includes(name)))), TABLES), 'SCHEMA_COVERAGE');
  verifyMedia(s.media, after);
  const cols=newColumns(s),idx=newIndexes(s);
  if(!after){check(cols.length===0&&idx.length===0,'UNEXPECTED_V3_SCHEMA');return;}
  check(cols.length===2&&MEDIA.every(t=>cols.some(c=>c.table_name===t&&c.data_type==='character varying'&&Number(c.character_maximum_length)===128&&c.is_nullable==='YES'&&c.column_default===null&&c.is_identity==='NO'&&c.is_generated==='NEVER')),'NEW_COLUMNS');
  check(idx.length===2&&MEDIA.every(t=>idx.some(i=>i.tablename===t&&i.indexname===`${t}_cloudinaryAssetId_key`&&i.indexdef===`CREATE UNIQUE INDEX "${t}_cloudinaryAssetId_key" ON public."${t}" USING btree ("cloudinaryAssetId")`&&i.valid===true&&i.ready===true)),'NEW_INDEXES');
}
export function verifyPreservation(before,after) {
  verifySnapshot(before,false);verifySnapshot(after,true);
  check(before.media.asset_digest === after.media.asset_digest, 'MEDIA_CHANGED');
  check(same(baselineColumns(before),baselineColumns(after)),'OLD_COLUMNS_CHANGED');
  check(same(baselineIndexes(before),baselineIndexes(after)),'OLD_INDEXES_CHANGED');
  check(same(before.constraints,after.constraints),'CONSTRAINTS_CHANGED');
  check(same(before.history,after.history.filter(r=>r.migration_name!==NEW)),'OLD_HISTORY_CHANGED');
}

async function snapshot(config, after) {
  const { Client } = await import('pg');
  const db = new Client(config);
  await db.connect();
  try {
    return await readSnapshot(db, after);
  } finally {
    await db.end();
  }
}

// Separated from connection setup for tests with a recording client.
export async function readSnapshot(db, after = false) {
  try {
    await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await db.query("SET LOCAL statement_timeout='20s'");
    await db.query("SET LOCAL lock_timeout='5s'");
    await db.query("SET LOCAL timezone='UTC'");
    await db.query("SET LOCAL search_path=pg_catalog");
    const rows=async (q,p=[]) => (await db.query(q,p)).rows;
    const one=async (q,p=[]) => (await rows(q,p))[0];
    const identity=await one("SELECT current_database() AS db,current_setting('transaction_read_only') AS read_only");
    check(identity.db === DATABASE && identity.read_only === 'on', 'TARGET_OR_CONCURRENCY');
    const tables=(await rows("SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE' ORDER BY table_name COLLATE \"C\"")).map(x=>x.table_name);
    check(same(tables,TABLES),'TABLE_SET');
    const {other_sessions}=await one("SELECT count(*)::text AS other_sessions FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() AND (backend_type='client backend' OR backend_type IS NULL)");
    check(other_sessions === '0', 'TARGET_OR_CONCURRENCY');
    const history = await rows(`
      SELECT migration_name, checksum, started_at::text AS started, finished_at::text AS completed,
             finished_at IS NOT NULL AS finished, rolled_back_at IS NOT NULL AS rolled_back,
             applied_steps_count, coalesce(length(logs), 0) AS log_length
      FROM public._prisma_migrations ORDER BY migration_name COLLATE "C"`);
    verifyHistory(history, after);
    const columns=await rows("SELECT table_name,column_name,ordinal_position,column_default,is_nullable,data_type,character_maximum_length,numeric_precision,numeric_scale,datetime_precision,udt_schema,udt_name,is_identity,identity_generation,is_generated,generation_expression,collation_schema,collation_name FROM information_schema.columns WHERE table_schema='public' ORDER BY table_name COLLATE \"C\",ordinal_position");
    const indexes=await rows("SELECT t.relname AS tablename,i.relname AS indexname,pg_get_indexdef(i.oid) AS indexdef,x.indisvalid AS valid,x.indisready AS ready FROM pg_index x JOIN pg_class i ON i.oid=x.indexrelid JOIN pg_class t ON t.oid=x.indrelid JOIN pg_namespace n ON n.oid=t.relnamespace WHERE n.nspname='public' ORDER BY t.relname COLLATE \"C\",i.relname COLLATE \"C\"");
    const constraints=await rows("SELECT t.relname AS table_name,c.conname AS name,c.contype AS type,pg_get_constraintdef(c.oid) AS definition,c.convalidated AS validated FROM pg_constraint c JOIN pg_class t ON t.oid=c.conrelid JOIN pg_namespace n ON n.oid=t.relnamespace WHERE n.nspname='public' ORDER BY t.relname COLLATE \"C\",c.conname COLLATE \"C\"");
    const media = await one(MEDIA_SUMMARY_SQL);
    if (after) {
      check(MEDIA.every(t => columns.some(c => c.table_name === t && c.column_name === 'cloudinaryAssetId')), 'NEW_COLUMNS');
      Object.assign(media, await one(`
        SELECT (SELECT count(*) FROM public."MediaAsset" WHERE "cloudinaryAssetId" IS NOT NULL) AS filled_assets,
               (SELECT count(*) FROM public."MediaCleanupTask" WHERE "cloudinaryAssetId" IS NOT NULL) AS filled_tasks`));
    }
    const result = { ...identity, tables, other_sessions, history, columns, indexes, constraints, media };
    verifySnapshot(result, after);
    await db.query('COMMIT');
    return result;
  } catch (error) {
    await db.query('ROLLBACK').catch(() => {});
    throw error;
  }
}

function prismaCommand(root,args,raw) {
  const require=createRequire(import.meta.url);
  const pkgPath=require.resolve('prisma/package.json');
  const pkg=JSON.parse(readFileSync(pkgPath,'utf8'));
  check(pkg.version==='7.9.1','PRISMA_VERSION');
  const cli=resolve(dirname(pkgPath),typeof pkg.bin==='string'?pkg.bin:pkg.bin.prisma);
  const r=spawnSync(process.execPath,[cli,...args],{cwd:root,env:{HOME:process.env.HOME,PATH:process.env.PATH,DATABASE_URL:raw,CI:'true',NODE_ENV:'test',ATENDEIA_DEPLOYMENT_STAGE:'homologation',EXTERNAL_INTEGRATIONS_ENABLED:'false',CHECKPOINT_DISABLE:'1'},encoding:'utf8',timeout:120000,maxBuffer:4*1024*1024,stdio:['ignore','pipe','pipe']});
  // Do not expose raw provider output on a public repository.
  return {ok:r.status===0&&!r.error,code:(String(r.stdout??'')+' '+String(r.stderr??'')).match(/\bP\d{4}\b/)?.[0]??null};
}
async function main(){
  let stage='authorization';let attempted=false;
  try{
    validateInvocation(process.env,process.argv.slice(2));
    const root=resolve(dirname(fileURLToPath(import.meta.url)),'../..');
    const raw=process.env.ATENDEIA_ACCEPTANCE_DATABASE_URL;
    stage='target';const config=validateUrl(raw);
    stage='files';verifyFiles(resolve(root,'prisma/migrations'));
    stage='preflight';const before=await snapshot(config, false);
    console.log(JSON.stringify({stage:'preflight',status:'approved',tables:32,history:7,assets:2,pending:0,linkedProducts:1,otherClientSessions:0}));
    stage='prisma_deploy';attempted=true;
    const deployed=prismaCommand(root,['migrate','deploy'],raw);
    console.log(JSON.stringify({stage:'prisma_deploy',...deployed}));
    stage='postflight';const after=await snapshot(config, true);
    console.log(JSON.stringify({stage:'postflight_observed',tables:after.tables.length,history:after.history.length,newColumns:newColumns(after).length,newIndexes:newIndexes(after).length}));
    check(deployed.ok,'DEPLOY_FAILED');verifyPreservation(before,after);
    stage='prisma_status';const status=prismaCommand(root,['migrate','status'],raw);check(status.ok,'PRISMA_STATUS');
    console.log(JSON.stringify({status:'migration_passed',tables:32,schemaTablesCompared:32,mediaAssetsCompared:2,oldHistoryPreserved:7,history:8,newColumns:2,newIndexes:2,oldMediaPreserved:2,linkedProductsPreserved:1,automaticBackfill:0}));
  }catch(e){
    // Error messages from pg, Node or Prisma may contain sensitive input. Only print fixed stages.
    console.error(JSON.stringify({status:'blocked_or_inconclusive',stage,mutationAttempted:attempted,automaticRetry:false}));
    process.exitCode=1;
  }
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href)await main();
