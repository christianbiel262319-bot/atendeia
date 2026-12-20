import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const BASE = "8ebaf429cdc9767d6a92d35f7425af9ff9f16fdc";
export const REF = "refs/heads/test/whatsapp-v1-20261218";
export const REPO = "christianbiel262319-bot/atendeia";
export const MODE = "DISPOSABLE_POSTGRES_REDIS_META_SIMULATED";
const sha = /^[a-f0-9]{40}$/u;
const markerPath = /^\.github\/whatsapp-approval\/whatsapp-v1-isolated-[a-z0-9-]{8,64}\.json$/u;

export function validateApproval({ env, event, parents, changes, ancestor, marker }) {
  if (env.GITHUB_ACTIONS !== "true" || env.RUNNER_ENVIRONMENT !== "github-hosted" ||
      env.GITHUB_RUN_ATTEMPT !== "1" || env.GITHUB_EVENT_NAME !== "push" || env.GITHUB_REPOSITORY !== REPO || env.GITHUB_REF !== REF ||
      event.ref !== REF || event.repository?.full_name !== REPO ||
      event.created !== false || event.deleted !== false || event.forced !== false ||
      !sha.test(event.before ?? "") || !sha.test(event.after ?? "") ||
      event.after !== env.GITHUB_SHA || parents.length !== 1 || parents[0] !== event.before || !ancestor) {
    throw new Error("Execução não autorizada: identidade/ref/histórico inválidos.");
  }
  if (changes.length !== 1 || changes[0].status !== "A" || !markerPath.test(changes[0].path))
    throw new Error("Execução não autorizada: commit deve adicionar somente um marcador novo.");
  const expected = { schemaVersion: 1, baseCommit: event.before, mode: MODE,
    authorizeDisposableSqlBootstrap: true, authorizeSimulatedTestsOnly: true,
    realMessages: false, externalServices: false };
  if (!marker || typeof marker !== "object" || Array.isArray(marker) ||
      Object.keys(marker).length !== Object.keys(expected).length ||
      Object.entries(expected).some(([k, v]) => marker[k] !== v))
    throw new Error("Execução não autorizada: escopo do marcador inválido.");
}

export function verifyCurrentApproval() {
  const env = process.env;
  if (env.GITHUB_ACTIONS !== "true" || env.RUNNER_ENVIRONMENT !== "github-hosted" ||
      env.GITHUB_RUN_ATTEMPT !== "1" || env.GITHUB_EVENT_NAME !== "push" || env.GITHUB_REPOSITORY !== REPO ||
      env.GITHUB_REF !== REF || !sha.test(env.GITHUB_SHA ?? "") || !env.GITHUB_EVENT_PATH)
    throw new Error("Execução restrita ao GitHub Actions hospedado e à branch de teste.");
  const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
  const git = (...args) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore","pipe","pipe"] });
  if (git("rev-parse", "HEAD").trim() !== env.GITHUB_SHA || !sha.test(event.before ?? "") ||
      !sha.test(event.after ?? "") || event.after !== env.GITHUB_SHA)
    throw new Error("Checkout/commit divergente.");
  const parents = git("show", "-s", "--format=%P", event.after).trim().split(" ").filter(Boolean);
  const raw = git("diff", "--name-status", "--no-renames", "-z", event.before, event.after).split("\0").filter(Boolean);
  const changes = [];
  for (let i = 0; i < raw.length; i += 2) changes.push({ status: raw[i], path: raw[i+1] });
  if (changes.length !== 1 || changes[0].status !== "A" || !markerPath.test(changes[0].path))
    throw new Error("Somente um marcador de aprovação novo é permitido.");
  let ancestor = true;
  try { git("merge-base", "--is-ancestor", BASE, event.before); } catch { ancestor = false; }
  const marker = JSON.parse(git("show", `${event.after}:${changes[0].path}`));
  validateApproval({ env, event, parents, changes, ancestor, marker });
  console.log("APPROVAL_OK: somente PostgreSQL/Redis descartáveis; Meta simulada.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) verifyCurrentApproval();
