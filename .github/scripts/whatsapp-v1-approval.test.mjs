import test from "node:test";
import assert from "node:assert/strict";
import { validateApproval, REPO, REF, MODE } from "./whatsapp-v1-approval.mjs";

const before = "a".repeat(40), after = "b".repeat(40);
function valid() {
  return { env: { GITHUB_ACTIONS: "true", RUNNER_ENVIRONMENT: "github-hosted", GITHUB_RUN_ATTEMPT: "1", GITHUB_EVENT_NAME: "push",
      GITHUB_REPOSITORY: REPO, GITHUB_REF: REF, GITHUB_SHA: after },
    event: { repository: { full_name: REPO }, ref: REF, before, after, created: false, deleted: false, forced: false },
    parents: [before], ancestor: true,
    changes: [{ status: "A", path: ".github/whatsapp-approval/whatsapp-v1-isolated-test-run-001.json" }],
    marker: { schemaVersion: 1, baseCommit: before, mode: MODE, authorizeDisposableSqlBootstrap: true,
      authorizeSimulatedTestsOnly: true, realMessages: false, externalServices: false } };
}
test("aprovação exata", () => assert.doesNotThrow(() => validateApproval(valid())));
for (const [name, mutate] of [
  ["main", x => x.env.GITHUB_REF = "refs/heads/main"],
  ["outro repositório", x => x.env.GITHUB_REPOSITORY = "other/repo"],
  ["runner não hospedado", x => x.env.RUNNER_ENVIRONMENT = "self-hosted"],
  ["reexecução sem novo marcador", x => x.env.GITHUB_RUN_ATTEMPT = "2"],
  ["evento pull request", x => x.env.GITHUB_EVENT_NAME = "pull_request_target"],
  ["push forçado", x => x.event.forced = true],
  ["branch criada", x => x.event.created = true],
  ["sha divergente", x => x.env.GITHUB_SHA = before],
  ["múltiplos pais", x => x.parents.push(after)],
  ["push com commits extras", x => x.parents = ["c".repeat(40)]],
  ["base sem código aprovado", x => x.ancestor = false],
  ["arquivo adicional", x => x.changes.push({ status: "M", path: "platform/package.json" })],
  ["marcador alterado", x => x.changes[0].status = "M"],
  ["caminho fora do escopo", x => x.changes[0].path = ".github/workflows/whatsapp-v1-isolated.yml"],
  ["base do marcador divergente", x => x.marker.baseCommit = after],
  ["sem autorização de inicialização descartável", x => x.marker.authorizeDisposableSqlBootstrap = false],
  ["sem autorização de testes", x => x.marker.authorizeSimulatedTestsOnly = false],
  ["envio real", x => x.marker.realMessages = true],
  ["serviço externo", x => x.marker.externalServices = true],
  ["chave extra", x => x.marker.extra = "unexpected"],
]) test("rejeita " + name, () => { const x = valid(); mutate(x); assert.throws(() => validateApproval(x)); });
