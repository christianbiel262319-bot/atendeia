import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { BASE, REPO, REF, PLAN, DDL_HASH, DDL, plan, verifyApproval, verifyFiles, sanitizeResults } from "./whatsapp-v11-guard.mjs";

// In-memory input for pure functions only. No marker file or event is created.
function example() {
  const before = "a".repeat(40), after = "b".repeat(40), tree = "c".repeat(40);
  return {
    env: { GITHUB_ACTIONS: "true", RUNNER_ENVIRONMENT: "github-hosted", GITHUB_EVENT_NAME: "push",
      GITHUB_RUN_ATTEMPT: "1", GITHUB_RUN_ID: "100", GITHUB_REPOSITORY: REPO, GITHUB_REF: REF,
      GITHUB_ACTOR: "christianbiel262319-bot", GITHUB_SHA: after },
    event: { repository: { full_name: REPO, id: 1277923089 }, sender: { login: "christianbiel262319-bot", id: 296125365 },
      ref: REF, before, after, forced: false, created: false, deleted: false },
    head: after, parents: [before], candidateParents: [BASE], tree,
    codeFiles: [...Object.keys(plan.original), ...Object.keys(plan.extra), PLAN],
    changes: [{ status: "A", path: ".github/whatsapp-approval/whatsapp-v11-bsuid-example-test.json", mode: "100644" }],
    marker: { schemaVersion: 2, sourceCommit: BASE, baseCommit: before, candidateTree: tree,
      mode: "V11_BSUID_DISPOSABLE_POSTGRES_REDIS_META_MOCK", bootstrapSqlCount: 8, disposableDdlSha256: DDL_HASH,
      authorizeDisposableSqlBootstrap: true, authorizeDisposableBsuidDdl: true, authorizeSimulatedTestsOnly: true,
      existingDatabase: false, realMessages: false, externalServices: false },
  };
}
test("contrato de autorização em memória", () => assert.doesNotThrow(() => verifyApproval(example())));
for (const [name, mutate] of [
  ["main", x => x.env.GITHUB_REF = "refs/heads/main"],
  ["branch da V1", x => x.event.ref = "refs/heads/test/whatsapp-v1-20261218"],
  ["repositório", x => x.env.GITHUB_REPOSITORY = "wrong/repo"],
  ["repositório recriado", x => x.event.repository.id++],
  ["ator", x => x.env.GITHUB_ACTOR = "other"],
  ["autor do evento", x => x.event.sender.id++],
  ["evento de PR", x => x.env.GITHUB_EVENT_NAME = "pull_request_target"],
  ["execução local", x => x.env.GITHUB_ACTIONS = "false"],
  ["executor próprio", x => x.env.RUNNER_ENVIRONMENT = "self-hosted"],
  ["repetição", x => x.env.GITHUB_RUN_ATTEMPT = "2"],
  ["push forçado", x => x.event.forced = true],
  ["criação", x => x.event.created = true],
  ["exclusão", x => x.event.deleted = true],
  ["checkout divergente", x => x.head = BASE],
  ["push múltiplo", x => x.parents = [BASE]],
  ["merge", x => x.parents.push(BASE)],
  ["base anterior incorreta", x => x.candidateParents = [x.event.before]],
  ["origem sem revisão", x => x.marker.sourceCommit = x.event.before],
  ["base divergente", x => x.marker.baseCommit = BASE],
  ["árvore divergente", x => x.marker.candidateTree = BASE],
  ["arquivo extra na candidata", x => x.codeFiles.push(".env")],
  ["arquivo ausente na candidata", x => x.codeFiles.pop()],
  ["arquivo junto da autorização", x => x.changes.push({ status: "M", path: "platform/package.json" })],
  ["marcador alterado", x => x.changes[0].status = "M"],
  ["marcador simbólico", x => x.changes[0].mode = "120000"],
  ["marcador V1", x => x.changes[0].path = ".github/whatsapp-approval/whatsapp-v1-isolated-example-test.json"],
  ["sem aprovação", x => x.marker = null],
  ["modo V1", x => x.marker.schemaVersion = 1],
  ["outra minuta", x => x.marker.disposableDdlSha256 = "0".repeat(64)],
  ["SQL adicional", x => x.marker.bootstrapSqlCount++],
  ["sem autorização de SQL", x => x.marker.authorizeDisposableSqlBootstrap = false],
  ["sem autorização de DDL", x => x.marker.authorizeDisposableBsuidDdl = false],
  ["sem testes simulados", x => x.marker.authorizeSimulatedTestsOnly = false],
  ["banco existente", x => x.marker.existingDatabase = true],
  ["mensagens reais", x => x.marker.realMessages = true],
  ["provedor externo", x => x.marker.externalServices = true],
  ["campo extra", x => x.marker.surprise = true],
]) test("bloqueia " + name, () => { const x = example(); mutate(x); assert.throws(() => verifyApproval(x)); });

test("confere conteúdos originais, adições e oito SQL sem executá-los", () => verifyFiles());
for (const p of [Object.keys(plan.original)[0], Object.keys(plan.bootstrap)[0], DDL, "platform/package-lock.json"]) {
  test("recusa bytes divergentes em " + p, () => {
    assert.throws(() => verifyFiles(path => path === p ? Buffer.from("alterado") : readFileSync(path)), /Divergência de integridade/u);
  });
}

function report(suite) {
  const { file, titles } = plan.suites[suite];
  return { success: true, numTotalTests: titles.length, numPassedTests: titles.length, numFailedTests: 0,
    numPendingTests: 0, numTodoTests: 0, numFailedTestSuites: 0, numPendingTestSuites: 0,
    testResults: [{ name: "/app/apps/api/" + file, status: "passed", message: "campo-privado",
      assertionResults: titles.map(title => ({ title, status: "passed", failureMessages: [], meta: "campo-privado" })) }] };
}
for (const suite of ["v1", "bsuid"]) {
  test(suite + " filtra metadados e valida toda a lista", () => {
    const out = sanitizeResults(suite, report(suite));
    assert.equal(out.passed, suite === "v1" ? 9 : 16);
    assert.equal(JSON.stringify(out).includes("campo-privado"), false);
  });
  for (const [label, change] of [
    ["totais falsos", r => r.numPassedTests--],
    ["resultado negativo", r => r.success = false],
    ["falha", r => r.numFailedTests++],
    ["pendência", r => r.numPendingTests++],
    ["todo", r => r.numTodoTests++],
    ["outro arquivo", r => r.testResults[0].name += ".alterado"],
    ["arquivo extra", r => r.testResults.push(r.testResults[0])],
    ["cenário ausente", r => r.testResults[0].assertionResults.pop()],
    ["cenário duplicado", r => r.testResults[0].assertionResults[1] = r.testResults[0].assertionResults[0]],
    ["cenário ignorado", r => r.testResults[0].assertionResults[0].status = "skipped"],
    ["erro individual", r => r.testResults[0].assertionResults[0].failureMessages.push("erro")],
  ]) test(suite + " rejeita " + label, () => {
    const r = report(suite); change(r); assert.throws(() => sanitizeResults(suite, r));
  });
}
