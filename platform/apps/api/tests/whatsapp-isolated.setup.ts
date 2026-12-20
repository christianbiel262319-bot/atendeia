// This dedicated config cannot be used against an arbitrary DB or Redis.
// It runs before imports of the service, Prisma or Redis.
const exact: Record<string, string> = {
  NODE_ENV: "test",
  ATENDEIA_DEPLOYMENT_STAGE: "test",
  ATENDEIA_WA_ISOLATED_RUN: "true",
  EXTERNAL_INTEGRATIONS_ENABLED: "true",
  DATABASE_URL: "postgresql://wa_fixture:wa_fixture_only@wa-postgres:5432/atendeia_wa_isolated",
  REDIS_URL: "redis://wa-redis:6379/0",
  META_APP_SECRET: "fixture-only-meta-app-secret",
  WHATSAPP_WEBHOOK_VERIFY_TOKEN: "fixture-only-webhook-verify",
  JWT_ACCESS_SECRET: "fixture-only-not-a-real-jwt-secret-for-whatsapp",
  SECRETS_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
  APP_ORIGIN: "http://127.0.0.1:5173",
  COOKIE_SECURE: "false",
  LOG_LEVEL: "silent",
};
for (const [name, value] of Object.entries(exact)) {
  if (process.env[name] !== value) throw new Error(`Fixture isolada obrigatória: ${name}`);
}
if (!/^[a-f0-9]{32}$/u.test(process.env.ATENDEIA_WA_RUN_NONCE ?? "")) throw new Error("Marcador isolado ausente");
for (const key of Object.keys(process.env)) {
  if (/^(OPENAI_|CLOUDINARY_|NEON_|STRIPE_|MERCADO_PAGO_|ASAAS_|RESEND_|ATENDEIA_ACCEPTANCE_DATABASE_URL|ATENDEIA_RUN_CLOUDINARY_LIVE)/u.test(key)
      && process.env[key]) throw new Error("Credencial ou configuração externa não permitida");
}
globalThis.fetch = () => Promise.reject(new Error("HTTP bloqueado: somente Meta simulada é permitida"));
