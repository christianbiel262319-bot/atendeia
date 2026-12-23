import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const REPO = "christianbiel262319-bot/atendeia";
export const REF = "refs/heads/test/whatsapp-v11-bsuid-20261221";
export const BASE = "7eca847ba7d50808133361e3cddb67520060a65d";
export const DDL = ".github/fixtures/whatsapp-v11/contatos-bsuid.sql.txt";
export const PLAN = ".github/scripts/whatsapp-v11-integrity.json";
export const DDL_HASH = "870cb40932ff5734bdaee960255000481002f26756ddfe9accbf9862a636214c";
export const plan = JSON.parse(readFileSync(new URL("./whatsapp-v11-integrity.json", import.meta.url), "utf8"));
const owner = "christianbiel262319-bot";
const validId = x => typeof x === "string" && /^[a-f0-9]{40}$/u.test(x) && !/^0+$/u.test(x);
const markerName = /^\.github\/whatsapp-approval\/whatsapp-v11-bsuid-[a-z0-9-]{8,64}\.json$/u;
function requireThat(value, reason) { if (!value) throw new Error("V1.1 bloqueada. " + reason); }
const sorted = a => [...a].sort();
const sameSet = (a,b) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
const digest = data => createHash("sha256").update(data).digest("hex");

export function verifyFiles(read = p => {
  const s = lstatSync(p);
  requireThat(s.isFile() && !s.isSymbolicLink(), "Arquivo comum obrigatório.");
  return readFileSync(p);
}) {
  requireThat(plan.base === BASE && plan.ddl === DDL && plan.extra[DDL] === DDL_HASH &&
    Object.keys(plan.original).length === 14 && Object.keys(plan.bootstrap).length === 8 &&
    Object.keys(plan.bootstrap).every(p => /^platform\/apps\/api\/prisma\/migrations\/[0-9a-z_]+\/migration\.sql$/u.test(p)),
    "Inventário incorreto.");
  for (const group of [plan.original, plan.bootstrap, plan.extra, plan.preserved]) {
    for (const [path, hash] of Object.entries(group)) {
      requireThat(digest(read(path)) === hash, "Divergência de integridade em " + path);
    }
  }
}

export function verifyContext(env, event) {
  requireThat(env.GITHUB_ACTIONS === "true" && env.RUNNER_ENVIRONMENT === "github-hosted" &&
    env.GITHUB_EVENT_NAME === "push" && env.GITHUB_RUN_ATTEMPT === "1" && /^[1-9][0-9]*$/u.test(env.GITHUB_RUN_ID ?? "") &&
    env.GITHUB_REPOSITORY === REPO && env.GITHUB_REF === REF && env.GITHUB_ACTOR === owner &&
    event.repository?.full_name === REPO && event.repository?.id === 1277923089 &&
    event.sender?.login === owner && event.sender?.id === 296125365 &&
    event.ref === REF && event.created === false && event.deleted === false && event.forced === false &&
    validId(event.before) && validId(event.after) && event.after === env.GITHUB_SHA && event.before !== event.after,
    "Evento, ator ou referência inválidos.");
}

export function verifyApproval({ env, event, head, parents, candidateParents, tree, codeFiles, changes, marker }) {
  verifyContext(env, event);
  requireThat(head === event.after && parents.length === 1 && parents[0] === event.before &&
    candidateParents.length === 1 && candidateParents[0] === BASE && validId(tree), "Histórico divergente.");
  const files = [...Object.keys(plan.original), ...Object.keys(plan.extra), PLAN];
  requireThat(new Set(files).size === files.length && sameSet(codeFiles, files), "Escopo da candidata divergente.");
  requireThat(changes.length === 1 && changes[0].status === "A" && changes[0].mode === "100644" &&
    markerName.test(changes[0].path), "Aprovação deve acrescentar somente um marcador V1.1 novo e regular.");
  const expected = {
    schemaVersion: 2, sourceCommit: BASE, baseCommit: event.before, candidateTree: tree,
    mode: "V11_BSUID_DISPOSABLE_POSTGRES_REDIS_META_MOCK",
    bootstrapSqlCount: 8, disposableDdlSha256: DDL_HASH,
    authorizeDisposableSqlBootstrap: true, authorizeDisposableBsuidDdl: true,
    authorizeSimulatedTestsOnly: true, existingDatabase: false, realMessages: false, externalServices: false,
  };
  requireThat(marker && typeof marker === "object" && !Array.isArray(marker) &&
    sameSet(Object.keys(marker), Object.keys(expected)) &&
    Object.entries(expected).every(([k,v]) => marker[k] === v), "Escopo de aprovação inválido.");
}

export function verifyCurrentApproval() {
  const env = process.env;
  requireThat(env.GITHUB_ACTIONS === "true" && env.GITHUB_EVENT_PATH && env.GITHUB_REF === REF,
    "Somente o executor hospedado autorizado pode iniciar os serviços.");
  const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
  verifyContext(env, event);
  const git = (...args) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore","pipe","pipe"] });
  const head = git("rev-parse", "HEAD").trim();
  requireThat(head === event.after, "Checkout divergente.");
  const parents = sha => git("show", "-s", "--format=%P", sha).trim().split(" ").filter(Boolean);
  const raw = git("diff", "--no-renames", "--name-status", "-z", event.before, head).split("\0");
  requireThat(raw.length === 3 && raw[0] === "A" && markerName.test(raw[1]), "Marcador isolado ausente.");
  const path = raw[1];
  const mode = git("ls-tree", head, "--", path).split(" ")[0];
  requireThat(mode === "100644" && Number(git("cat-file", "-s", head + ":" + path)) < 2048, "Marcador inválido.");
  const marker = JSON.parse(git("show", head + ":" + path));
  const codeFiles = git("diff", "--no-renames", "--name-only", "-z", BASE, event.before).split("\0").filter(Boolean);
  const tree = git("rev-parse", event.before + "^{tree}").trim();
  verifyApproval({ env, event, head, parents: parents(head), candidateParents: parents(event.before),
    tree, changes: [{ status: raw[0], path, mode }], codeFiles, marker });
  requireThat(!git("status","--porcelain","--untracked-files=all","--ignored").trim(), "Checkout deve estar limpo.");
  verifyFiles();
  console.log("V11_APPROVAL_OK", event.before, tree, head);
}

export function sanitizeResults(suite, r) {
  requireThat(suite === "v1" || suite === "bsuid", "Suíte desconhecida.");
  const expected = plan.suites[suite];
  const n = suite === "v1" ? 9 : 16;
  requireThat(expected.titles.length === n && new Set(expected.titles).size === n &&
    r?.success === true && r.numTotalTests === n && r.numPassedTests === n &&
    r.numFailedTests === 0 && r.numPendingTests === 0 && r.numTodoTests === 0 &&
    r.numFailedTestSuites === 0 && r.numPendingTestSuites === 0 && r.testResults?.length === 1,
    "Totais de teste inválidos.");
  const file = r.testResults[0];
  requireThat(file.status === "passed" && file.name === "/app/apps/api/" + expected.file &&
    file.assertionResults?.length === n && file.assertionResults.every(a => a.status === "passed" &&
      a.failureMessages?.length === 0) && sameSet(file.assertionResults.map(a => a.title), expected.titles),
    "Cenário ausente, repetido, divergente ou não aprovado.");
  // Only allow expected names and counts out of the isolated container.
  return { suite, success: true, passed: n, total: n, failed: 0, skipped: 0,
    cases: expected.titles.map(title => ({ title, status: "passed" })) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, suite, path, ...rest] = process.argv.slice(2);
  if (command === "authorize" && !suite) verifyCurrentApproval();
  else if (command === "result" && path && rest.length === 0) {
    const stat = lstatSync(path);
    requireThat(stat.isFile() && stat.size > 0 && stat.size < 1024 * 1024, "JSON inválido.");
    console.log(JSON.stringify(sanitizeResults(suite, JSON.parse(readFileSync(path, "utf8"))), null, 2));
  } else throw new Error("Operação da guarda inválida.");
}
