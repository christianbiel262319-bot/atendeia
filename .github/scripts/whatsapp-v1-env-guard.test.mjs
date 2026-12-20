import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const setup = fileURLToPath(new URL("../../platform/apps/api/tests/whatsapp-isolated.setup.ts", import.meta.url));
const valid = {
  NODE_ENV: "test", ATENDEIA_DEPLOYMENT_STAGE: "test", ATENDEIA_WA_ISOLATED_RUN: "true", EXTERNAL_INTEGRATIONS_ENABLED: "true",
  DATABASE_URL: "postgresql://wa_fixture:wa_fixture_only@wa-postgres:5432/atendeia_wa_isolated",
  REDIS_URL: "redis://wa-redis:6379/0", META_APP_SECRET: "fixture-only-meta-app-secret",
  WHATSAPP_WEBHOOK_VERIFY_TOKEN: "fixture-only-webhook-verify",
  JWT_ACCESS_SECRET: "fixture-only-not-a-real-jwt-secret-for-whatsapp",
  SECRETS_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"), APP_ORIGIN: "http://127.0.0.1:5173", COOKIE_SECURE: "false", LOG_LEVEL: "silent",
  ATENDEIA_WA_RUN_NONCE: "a".repeat(32),
};
const launch = (env, probe = false) => spawnSync(process.execPath, probe
  ? ["--input-type=module", "-e", `await import(${JSON.stringify(new URL("../../platform/apps/api/tests/whatsapp-isolated.setup.ts", import.meta.url).href)}); await fetch("https://example.invalid").then(()=>process.exit(3), e=>{ if (!String(e).includes("HTTP bloqueado")) process.exit(4); });`]
  : [setup], { env, encoding: "utf8", timeout: 5000 });
test("aceita somente ambiente fictício e bloqueia HTTP sem fallback", () => assert.equal(launch(valid, true).status, 0));
for (const [name, patch] of [
  ["destino PostgreSQL externo", { DATABASE_URL: "postgresql://test:test@database.example.invalid/atendeia" }],
  ["Redis externo", { REDIS_URL: "redis://other.example.invalid:6379" }],
  ["banco localhost não identificado", { DATABASE_URL: "postgresql://wa_fixture:wa_fixture_only@localhost:5432/atendeia_wa_isolated" }],
  ["produção", { ATENDEIA_DEPLOYMENT_STAGE: "production" }],
  ["sem sinal de autorização", { ATENDEIA_WA_ISOLATED_RUN: "false" }],
  ["nonce inválido", { ATENDEIA_WA_RUN_NONCE: "wrong" }],
  ["token webhook não fictício", { WHATSAPP_WEBHOOK_VERIFY_TOKEN: "invalid-fixture-value" }],
  ["credencial OpenAI", { OPENAI_API_KEY: "fixture-for-rejection-only" }],
  ["credencial Cloudinary", { CLOUDINARY_API_SECRET: "fixture-for-rejection-only" }],
  ["credencial Neon", { ATENDEIA_ACCEPTANCE_DATABASE_URL: "fixture-for-rejection-only" }],
]) test("bloqueia " + name, () => { const outcome = launch({ ...valid, ...patch }); assert.equal(outcome.status, 1); assert.match(outcome.stderr, /Fixture isolada|Marcador isolado|Credencial ou configuração externa/u); });
