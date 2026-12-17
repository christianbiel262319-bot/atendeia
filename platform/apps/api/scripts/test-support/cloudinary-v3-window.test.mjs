import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {waitForWindow, phaseAllowed} from './cloudinary-v3-window.mjs';

const repo = 'christianbiel262319-bot/atendeia';
const branch = 'refs/heads/test/cloudinary-real-20261031';
const env = {
  V3_APPROVAL: 'AUTORIZO-NEON-CLOUDINARY-V3-ESQUEMA-20261217',
  GITHUB_ACTIONS: 'true', GITHUB_ACTOR: 'christianbiel262319-bot',
  GITHUB_TRIGGERING_ACTOR: 'christianbiel262319-bot', GITHUB_REPOSITORY: repo,
  GITHUB_REF: branch, GITHUB_EVENT_NAME: 'push', GITHUB_RUN_ATTEMPT: '1',
  GITHUB_WORKFLOW_REF: repo + '/.github/workflows/cloudinary-v3-final.yml@' + branch,
  GITHUB_SHA:'d'.repeat(40), GITHUB_WORKFLOW_SHA:'d'.repeat(40),
  EXTERNAL_INTEGRATIONS_ENABLED:'false', ATENDEIA_RUN_CLOUDINARY_LIVE:'false',
  ATENDEIA_RUN_MEDIA_POSTGRES_TESTS:'false',
};
test('schema and images are separate and have no default',()=>{
  const two={...env,V3_APPROVAL:'AUTORIZO-CLOUDINARY-V3-DUAS-IMAGENS-20261217'};
  assert.ok(phaseAllowed(env,'schema') && phaseAllowed(two,'images'));
  assert.ok(!phaseAllowed(env,'images') && !phaseAllowed(two,'schema'));
  assert.ok(!phaseAllowed(env,undefined));
});
for (const key of [...Object.keys(env),'DATABASE_URL','PGOPTIONS','NODE_TLS_REJECT_UNAUTHORIZED','ATENDEIA_MIGRATION_APPROVAL']) {
  test('reject unexpected '+key,()=>assert.equal(phaseAllowed({...env,[key]:'other'},'schema'),false));
}
function harness(sequence, opts={}) {
  const queries=[];
  let elapsed=0, probes=0;
  async function query(q) {
    queries.push(q);
    if(q.startsWith('SELECT')) {
      const others=sequence[Math.min(probes++,sequence.length-1)];
      if (opts.error) throw Error('TEST_PROVIDER');
      elapsed+=opts.latency??0;
      return {rows:opts.empty?[]:[{db:'atendeia_homologacao',ro:'on',others,...opts.row}]};
    }
    if(q==='ROLLBACK' && opts.rollbackError) throw Error('TEST_ROLLBACK');
    return {rows:[]};
  }
  const pause=async t=>{
    assert.equal(queries.at(-1),'ROLLBACK');
    assert.ok(t>0 && t<=5000);
    elapsed+=t;
  };
  return {queries, count:()=>probes, time:()=>elapsed, run:()=>waitForWindow({query},()=>elapsed,pause)};
}
for(const [sequence,count] of [[['0'],2],[['1','0'],3],[['0','3','0','0'],4],[['7','1','0','2','0'],6]]) {
  test('requires two fresh snapshots '+sequence,async()=>{
    const h=harness(sequence);
    await h.run();
    assert.equal(h.count(),count);
    assert.equal(h.time(),(count-1)*5000);
    assert.equal(h.queries.length,4*count);
    for(let i=0;i<h.queries.length;i+=4) {
      assert.equal(h.queries[i],'BEGIN READ ONLY');
      assert.equal(h.queries[i+1],"SET LOCAL statement_timeout='5s'");
      assert.match(h.queries[i+2],/^SELECT .*pg_catalog\.pg_stat_activity.*pid<>pg_backend_pid\(\).*backend_type IS NULL/);
      assert.equal(h.queries[i+3],'ROLLBACK');
    }
    assert.doesNotMatch(h.queries.join(' '),/terminate|cancel|UPDATE|INSERT|DELETE|DROP|COMMIT|ALTER|CREATE|;/i);
  });
}
test('permanent occupancy stops without terminating anyone',async()=>{
  const h=harness(['1']);
  await assert.rejects(h.run(),/WINDOW_BUSY/);
  assert.equal(h.time(),90000);
  assert.equal(h.count(),18);
});
test('a late positive probe cannot authorize after deadline',async()=>{
  const h=harness(['0'],{latency:43000});
  await assert.rejects(h.run(),/WINDOW_BUSY/);
});
for(const [name,opts] of Object.entries({
  wrongDb:{row:{db:'other'}}, writable:{row:{ro:'off'}}, missing:{empty:true},
  nullCount:{row:{others:null}}, number:{row:{others:0}}, malformed:{row:{others:'-1'}},
  readFailure:{error:true}, rollbackFailure:{rollbackError:true}
})) test('immediate stop on '+name,async()=>{
  const h=harness(['0'],opts);
  await assert.rejects(h.run());
  assert.equal(h.count(),1);
  assert.equal(h.queries.at(-1),'ROLLBACK');
});
test('CLI denies unapproved calls without printing the supplied value',()=>{
  const res=spawnSync(process.execPath,[fileURLToPath(new URL('./cloudinary-v3-window.mjs',import.meta.url)),'images'],
    {env:{ATENDEIA_ACCEPTANCE_DATABASE_URL:'not-a-secret-test-string'},encoding:'utf8'});
  assert.equal(res.status,1);
  assert.equal(res.stdout,'');
  assert.equal(res.stderr.trim(),'V3_STOP_AUTHORIZATION');
});
