import { randomUUID } from "node:crypto";
import { Redis } from "ioredis";
import { QueueEvents } from "bullmq";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma, disconnectDatabase } from "../src/infra/database/prisma.js";
import { closeQueues, getWebhookQueue } from "../src/infra/queues/queues.js";
import { connectRedis, disconnectRedis } from "../src/infra/redis/redis.js";
import { WhatsAppService } from "../src/modules/whatsapp/whatsapp.service.js";
import { WhatsAppOutboundService } from "../src/modules/whatsapp/outbound.service.js";
import { createWhatsAppWebhookWorker } from "../src/workers/whatsapp-webhook.worker.js";
import { outboundIntentId } from "../src/modules/whatsapp/whatsapp-scope.js";

const api = new WhatsAppService(), outbound = new WhatsAppOutboundService();
const phoneMap = new Map<string, Set<string>>();
const posts: Array<{ phone: string; to: string; token: string; id: string }> = [];
let nextNumber = 100000, responseMode: "success" | "timeout" | "collision" = "success";
let collisionId = "";
let raceGate: { waba: string; count: number; release: () => void; promise: Promise<void> } | undefined;
let events: QueueEvents | undefined;
let eventsRedis: Redis | undefined;
let worker: ReturnType<typeof createWhatsAppWebhookWorker> | undefined;
const nonce = process.env.ATENDEIA_WA_RUN_NONCE!;
const redisUrl = "redis://wa-redis:6379/0";
const verifiedToken = (token: string) => /^fixture-only-token-[a-f0-9-]+$/u.test(token);
type Fixture = Awaited<ReturnType<typeof fixture>>;

function number(waba: string) {
  const phone = String(++nextNumber);
  const allowed = phoneMap.get(waba) ?? new Set<string>();
  allowed.add(phone); phoneMap.set(waba, allowed); return phone;
}
function makeAccount() { const waba = String(++nextNumber); return { waba, phone: number(waba) }; }

async function mockMeta(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  // No fallback to original fetch, no redirects, no unapproved hosts or paths.
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.origin !== "https://graph.facebook.com" || url.username || url.password || init?.redirect !== "error")
    throw new Error("Unexpected HTTP transport");
  const authorization = new Headers(init.headers).get("authorization") ?? "";
  const token = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  if (!verifiedToken(token)) throw new Error("Non-fixture token");
  const parts = url.pathname.split("/").filter(Boolean);
  if (!/^v\d+\.\d+$/u.test(parts[0] ?? "")) throw new Error("Unexpected API path");
  const key = parts[1] ?? "";
  if (init.method === "POST" && parts.length === 3 && parts[2] === "messages" &&
      [...phoneMap.values()].some(p => p.has(key))) {
    if (typeof init.body !== "string") throw new Error("Unexpected Meta body");
    const body = JSON.parse(init.body) as { to?: string; text?: { body?: string } };
    if (!body.to || !/^990\d{9}$/u.test(body.to) || !body.text?.body) throw new Error("Non-fixture recipient");
    const id = responseMode === "collision" ? collisionId : "wamid.fixture." + randomUUID();
    posts.push({ phone: key, to: body.to, token, id });
    if (responseMode === "timeout") throw new Error("Simulated ambiguous POST");
    return Response.json({ messaging_product: "whatsapp", messages: [{ id }] });
  }
  if ((!init.method || init.method === "GET") && parts.length === 3 && parts[2] === "phone_numbers" && phoneMap.has(key)) {
    if (raceGate?.waba === key) {
      raceGate.count++;
      if (raceGate.count === 2) raceGate.release();
      await raceGate.promise;
    }
    return Response.json({ data: [...phoneMap.get(key)!].map(id => ({ id })) });
  }
  if ((!init.method || init.method === "GET") && parts.length === 2 && [...phoneMap.values()].some(p => p.has(key)))
    return Response.json({ id: key, display_phone_number: "fixture-only" });
  throw new Error("Unexpected Meta route");
}

async function fixture(account = makeAccount()) {
  const key = randomUUID();
  const tenant = await prisma.tenant.create({ data: { name: "Fixture " + key, slug: "wa-" + key } });
  const user = await prisma.user.create({ data: { email: key + "@example.test", fullName: "Fixture", passwordHash: "fixture-not-a-login" } });
  const member = await prisma.membership.create({ data: { userId: user.id, tenantId: tenant.id, role: "OWNER" } });
  const to = "990" + String(++nextNumber).padStart(9, "0");
  const contact = await prisma.contact.create({ data: { tenantId: tenant.id, whatsappUserId: to } });
  const conversation = await prisma.conversation.create({ data: { tenantId: tenant.id, contactId: contact.id } });
  return { ...account, tenantId: tenant.id, userId: user.id, memberId: member.id, conversationId: conversation.id,
    to, token: "fixture-only-token-" + key };
}
const connectionInput = (f: Fixture) => ({ phoneNumberId: f.phone, businessAccountId: f.waba, accessToken: f.token });
const context = (f: Fixture) => ({ tenantId: f.tenantId, userId: f.userId, role: "OWNER" as const });
async function connected() { const f = await fixture(); await api.connect(context(f), connectionInput(f)); return f; }
const intent = (f: Fixture, requestId = randomUUID()) => ({
  tenantId: f.tenantId, conversationId: f.conversationId, userId: f.userId, requestId, sender: "HUMAN" as const, body: "Mensagem sintética",
});
function hook(f: Fixture, value: object, waba = f.waba) {
  return Buffer.from(JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: waba,
    changes: [{ field: "messages", value: { metadata: { phone_number_id: f.phone }, ...value } }] }] }));
}
const inbound = (f: Fixture, id: string) => ({ messages: [{ id, from: f.to, type: "text", text: { body: "Pergunta sintética" } }] });
async function eventFor(f: Fixture, externalEventId: string) {
  return prisma.webhookEvent.findUniqueOrThrow({ where: { tenantId_externalEventId: { tenantId: f.tenantId, externalEventId } } });
}
async function startWorker() {
  if (worker) throw new Error("Worker already started");
  worker = createWhatsAppWebhookWorker();
  await worker.worker.waitUntilReady();
}
async function stopWorker() {
  const running = worker; worker = undefined;
  if (!running) return;
  try { await running.worker.close(); } finally {
    running.connection.disconnect(); running.realtimePublisher.disconnect();
  }
}
async function awaitJob(id: string) {
  const job = await getWebhookQueue().getJob(id);
  if (!job || !events) throw new Error("Job or QueueEvents missing");
  await job.waitUntilFinished(events, 20_000);
  expect(await job.getState()).toBe("completed");
}

beforeAll(async () => {
  // Independent PostgreSQL marker and Redis marker, plus empty business data.
  // Never write before both markers match the isolated runner's nonce.
  const identity = await prisma.$queryRaw<Array<{ nonce: string; database: string; owner: string }>>`
    SELECT nonce, current_database() AS database, current_user AS owner FROM wa_harness.identity
  `;
  expect(identity).toEqual([{ nonce, database: "atendeia_wa_isolated", owner: "wa_fixture" }]);
  const probe = new Redis(redisUrl, { lazyConnect: true, maxRetriesPerRequest: 1 });
  try {
    await probe.connect();
    expect(await probe.get("wa:harness:identity")).toBe(nonce);
    expect(await probe.dbsize()).toBe(1);
  } finally { probe.disconnect(); }
  expect(await prisma.tenant.count()).toBe(0);
  expect(await prisma.user.count()).toBe(0);
  expect(await prisma.message.count()).toBe(0);
  expect(await prisma.webhookEvent.count()).toBe(0);
  vi.stubGlobal("fetch", mockMeta);
  await connectRedis();
  await getWebhookQueue().waitUntilReady();
  eventsRedis = new Redis(redisUrl, { maxRetriesPerRequest: null });
  events = new QueueEvents("whatsapp-webhooks", { connection: eventsRedis });
  await events.waitUntilReady();
});
beforeEach(() => { posts.length = 0; responseMode = "success"; raceGate = undefined; collisionId = ""; });
afterAll(async () => {
  // All fixtures live only in the new ephemeral containers, which the runner
  // removes. Never delete rows, flush Redis or connect to an existing service.
  try { await stopWorker(); } finally {
    try { await events?.close(); } finally {
      eventsRedis?.disconnect();
      try { await closeQueues(); } finally {
        try { await disconnectRedis(); } finally { await disconnectDatabase(); vi.unstubAllGlobals(); }
      }
    }
  }
});

describe("WhatsApp V1 com PostgreSQL e BullMQ reais, Meta exclusivamente simulada", () => {
  it("01: concorrência real pelo mesmo número permite um dono e um token", async () => {
    const account = makeAccount(), a = await fixture(account), b = await fixture(account);
    let release: () => void = () => { throw new Error("Race barrier not initialized"); };
    const promise = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Concurrent fixture barrier timeout")), 10_000);
      release = () => { clearTimeout(timeout); resolve(); };
    });
    const gate = { waba: account.waba, count: 0, release, promise }; raceGate = gate;
    const result = await Promise.allSettled([api.connect(context(a), connectionInput(a)), api.connect(context(b), connectionInput(b))]);
    expect(gate.count).toBe(2);
    expect(result.filter(x => x.status === "fulfilled")).toHaveLength(1);
    const loser = result.find(x => x.status === "rejected") as PromiseRejectedResult;
    expect(loser.reason).toMatchObject({ code: "FORBIDDEN" });
    const owned = await prisma.whatsAppConnection.findUniqueOrThrow({ where: { phoneNumberId: account.phone } });
    expect([a.tenantId,b.tenantId]).toContain(owned.tenantId);
    expect(await prisma.tenantSecret.count({ where: { tenantId: { in: [a.tenantId,b.tenantId] }, type: "WHATSAPP_ACCESS_TOKEN" } })).toBe(1);
    const other = owned.tenantId === a.tenantId ? b : a;
    expect(await api.getConnection(context(other))).toBeNull();
    expect(posts).toHaveLength(0);
  });
  it("02: dois números concorrentes no mesmo tenant não substituem a conexão", async () => {
    const f = await fixture(), second = number(f.waba);
    const result = await Promise.allSettled([api.connect(context(f), connectionInput(f)),
      api.connect(context(f), { ...connectionInput(f), phoneNumberId: second, accessToken: "fixture-only-token-" + randomUUID() })]);
    expect(result.filter(x => x.status === "fulfilled")).toHaveLength(1);
    expect((result.find(x => x.status === "rejected") as PromiseRejectedResult).reason).toMatchObject({ code: "WHATSAPP_SINGLE_NUMBER_REQUIRED" });
    expect(await prisma.whatsAppConnection.count({ where: { tenantId: f.tenantId } })).toBe(1);
    expect(await prisma.tenantSecret.count({ where: { tenantId: f.tenantId } })).toBe(1);
  });
  it("03: dois envios concorrentes com mesma operação têm uma reserva e um POST simulado", async () => {
    const a = await connected(), input = intent(a);
    const result = await Promise.all([outbound.send(input), outbound.send(input)]);
    expect(result[0]?.id).toBe(result[1]?.id);
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ phone: a.phone, to: a.to, token: a.token });
    const row = await prisma.message.findUniqueOrThrow({ where: { id: result[0]!.id } });
    expect(row).toMatchObject({ tenantId: a.tenantId, status: "SENT", externalMessageId: posts[0]!.id });
    expect(await prisma.message.count({ where: { tenantId: a.tenantId, direction: "OUTBOUND" } })).toBe(1);
    await expect(outbound.send({ ...input, body: "Texto diferente" })).rejects.toMatchObject({ code: "WHATSAPP_INTENT_CONFLICT" });
    expect(posts).toHaveLength(1);
  });
  it("04: falha ambígua de transporte mantém reserva durável e não reenvia", async () => {
    const a = await connected(), input = intent(a); responseMode = "timeout";
    const saved = await outbound.send(input); responseMode = "success";
    expect(saved?.status).toBe("QUEUED");
    const retried = await new WhatsAppOutboundService().send(input);
    expect(retried?.id).toBe(saved?.id); expect(retried?.status).toBe("QUEUED");
    expect(posts).toHaveLength(1);
    expect(await prisma.message.findUniqueOrThrow({ where: { id: saved!.id } })).toMatchObject({ status: "QUEUED", externalMessageId: null });
  });
  it("05: conflito real na confirmação do PostgreSQL não libera novo POST", async () => {
    const a = await connected(), input = intent(a);
    collisionId = "wamid.fixture." + randomUUID();
    await prisma.message.create({ data: { tenantId: a.tenantId, conversationId: a.conversationId,
      status: "SENT", sender: "HUMAN", direction: "OUTBOUND", body: "Controle sintético", externalMessageId: collisionId } });
    responseMode = "collision";
    await expect(outbound.send(input)).rejects.toMatchObject({ code: "P2002" });
    responseMode = "success";
    const retried = await outbound.send(input);
    expect(retried).toMatchObject({ status: "QUEUED", externalMessageId: null });
    expect(posts).toHaveLength(1); expect(await prisma.message.count({ where: { tenantId: a.tenantId } })).toBe(2);
  });
  it("06: tenants não cruzam conversa, segredo nem requestId", async () => {
    const a = await connected(), b = await connected(), request = randomUUID();
    await expect(outbound.send({ ...intent(b, request), conversationId: a.conversationId })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(posts).toHaveLength(0);
    const [first, second] = await Promise.all([outbound.send(intent(a, request)), outbound.send(intent(b, request))]);
    expect(first?.id).not.toBe(second?.id);
    expect(posts).toHaveLength(2);
    expect(posts).toEqual(expect.arrayContaining([expect.objectContaining({ phone: a.phone, to: a.to, token: a.token }),
      expect.objectContaining({ phone: b.phone, to: b.to, token: b.token })]));
    await expect(prisma.message.create({ data: { tenantId: b.tenantId, conversationId: a.conversationId,
      direction: "OUTBOUND", sender: "HUMAN", status: "QUEUED", body: "Bloqueio relacional sintético" } })).rejects.toMatchObject({ code: "P2003" });
    expect(await prisma.message.count({ where: { tenantId: b.tenantId, conversationId: a.conversationId } })).toBe(0);
  });
  it("07: webhook repetido usa fila real, grava entrada única e transfere sem IA", async () => {
    const a = await connected(), id = "wamid.fixture." + randomUUID();
    expect(await api.acceptWebhook(hook(a, inbound(a, id), "999999"))).toEqual({ accepted: 0, ignored: 1 });
    expect(await prisma.webhookEvent.count({ where: { tenantId: a.tenantId } })).toBe(0);
    await Promise.all([api.acceptWebhook(hook(a, inbound(a, id))), api.acceptWebhook(hook(a, inbound(a, id)))]);
    const event = await eventFor(a, "message:" + id);
    expect(await getWebhookQueue().getJob(event.id)).toBeDefined();
    await startWorker();
    try { await awaitJob(event.id); } finally { await stopWorker(); }
    expect(await api.acceptWebhook(hook(a, inbound(a, id)))).toEqual({ accepted: 0, ignored: 1 });
    expect(await prisma.webhookEvent.count({ where: { tenantId: a.tenantId } })).toBe(1);
    expect(await eventFor(a, "message:" + id)).toMatchObject({ status: "PROCESSED", attempts: 1 });
    expect(await prisma.message.count({ where: { tenantId: a.tenantId, externalMessageId: id, direction: "INBOUND" } })).toBe(1);
    expect(await prisma.conversation.findUniqueOrThrow({ where: { id: a.conversationId } })).toMatchObject({ status: "WAITING_HUMAN", needsHumanReason: "AI_DISABLED" });
    expect(posts).toHaveLength(0);
  });
  it("08: retomada de PROCESSING por worker novo bloqueia tentativa antiga e não duplica a entrada", async () => {
    const a = await connected(), id = "wamid.fixture." + randomUUID();
    await api.acceptWebhook(hook(a, inbound(a,id)));
    const event = await eventFor(a, "message:" + id);
    // Simulate database state left after the original worker persisted input.
    await prisma.webhookEvent.update({ where: { id: event.id }, data: { status: "PROCESSING", attempts: 2 } });
    await prisma.message.create({ data: { tenantId: a.tenantId, conversationId: a.conversationId,
      direction: "INBOUND", sender: "CUSTOMER", status: "RECEIVED", body: "Pergunta sintética", externalMessageId: id } });
    await expect(outbound.send({ tenantId: a.tenantId, conversationId: a.conversationId, sender: "AI",
      body: "Resposta sintética", webhookEventId: event.id, attempt: 1, phoneNumberId: a.phone, businessAccountId: a.waba, to: a.to,
      ai: { confidence: 0.9, canAnswer: true, needsHuman: false, reason: "FIXTURE" } })).resolves.toBeNull();
    expect(await prisma.message.findUnique({ where: { id: outboundIntentId(a.tenantId, "AI", event.id) } })).toBeNull();
    await startWorker();
    try { await awaitJob(event.id); } finally { await stopWorker(); }
    expect(await eventFor(a, "message:" + id)).toMatchObject({ status: "PROCESSED", attempts: 3 });
    expect(await prisma.message.count({ where: { tenantId: a.tenantId, externalMessageId: id } })).toBe(1);
    expect(posts).toHaveLength(0);
  });
  it("09: recibos fora de ordem passam pela fila sem regredir READ nem cruzar tenant", async () => {
    const a = await connected(), b = await connected();
    const message = await outbound.send(intent(a)); const ext = message!.externalMessageId!;
    expect(message?.status).toBe("SENT");
    await startWorker();
    try {
      for (const [f,status,ts] of [[a,"read","1700000001"],[a,"delivered","1700000002"],[a,"failed","1700000003"],[b,"read","1700000004"]] as const) {
        await api.acceptWebhook(hook(f, { statuses: [{ id: ext, status, timestamp: ts }] }));
        const event = await eventFor(f, `status:${ext}:${status}:${ts}`);
        await awaitJob(event.id);
      }
    } finally { await stopWorker(); }
    expect(await prisma.message.findUniqueOrThrow({ where: { id: message!.id } })).toMatchObject({ tenantId: a.tenantId, status: "READ" });
    expect(await prisma.message.count({ where: { tenantId: b.tenantId } })).toBe(0);
    expect(posts).toHaveLength(1);
  });
});
