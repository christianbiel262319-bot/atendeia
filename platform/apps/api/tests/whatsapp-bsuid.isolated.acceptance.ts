import { createHmac, randomUUID } from "node:crypto";
import pg from "pg";
import { Redis } from "ioredis";
import { QueueEvents } from "bullmq";
import type { Request as ApiRequest, Response as ApiResponse } from "express";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma, disconnectDatabase } from "../src/infra/database/prisma.js";
import { closeQueues, getWebhookQueue } from "../src/infra/queues/queues.js";
import { connectRedis, disconnectRedis } from "../src/infra/redis/redis.js";
import { AiService } from "../src/modules/ai/ai.service.js";
import { WhatsAppController } from "../src/modules/whatsapp/whatsapp.controller.js";
import { WhatsAppService } from "../src/modules/whatsapp/whatsapp.service.js";
import { WhatsAppOutboundService } from "../src/modules/whatsapp/outbound.service.js";
import { createWhatsAppWebhookWorker } from "../src/workers/whatsapp-webhook.worker.js";

const api = new WhatsAppService(), controller = new WhatsAppController(), outbound = new WhatsAppOutboundService();
const nonce = process.env.ATENDEIA_WA_RUN_NONCE;
const redisUrl = "redis://wa-redis:6379/0";
const externalId = () => "wamid.fixture.bsuid." + randomUUID();
const userId = () => "BR.Fixture" + randomUUID().replaceAll("-", "");
const maxId = "BR." + "Zx08".repeat(32);
let counter = 800000;
const tel = () => "990" + String(++counter).padStart(9, "0");
let events: QueueEvents | undefined, eventsRedis: Redis | undefined;
let worker: ReturnType<typeof createWhatsAppWebhookWorker> | undefined;
type Account = { tenantId: string; operator: string; waba: string; phone: string; token: string };
const accounts = new Map<string, Account>();
const posts: Array<{ tenantId: string; phone: string; id: string; via: "recipient" | "to"; target: string }> = [];
let timeout = false, unexpected = 0;
function rejectHttp(): never {
  unexpected++;
  throw new Error("Requisição fora do contrato da simulação");
}

// No real transport is retained, even on error. Track violations even if the caller catches them.
function meta(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.origin !== "https://graph.facebook.com" || url.username || url.password || url.hash ||
      init?.redirect !== "error" || !/^\/v[0-9]+\.[0-9]+\/[0-9]+(?:\/(?:messages|phone_numbers))?$/u.test(url.pathname)) rejectHttp();
  const f = accounts.get(new Headers(init.headers).get("authorization") ?? "");
  if (!f) rejectHttp();
  const [, , key, path] = url.pathname.split("/");
  if ((init.method ?? "GET") === "GET") {
    if (key === f.phone && !path) return Promise.resolve(Response.json({ id: key, display_phone_number: "fixture-only" }));
    if (key === f.waba && path === "phone_numbers") return Promise.resolve(Response.json({ data: [{ id: f.phone }] }));
    rejectHttp();
  }
  if (init.method !== "POST" || key !== f.phone || path !== "messages" || url.search || typeof init.body !== "string") rejectHttp();
  const body = JSON.parse(init.body) as {
    messaging_product?: string; recipient_type?: string; to?: string; recipient?: string; type?: string; text?: { body?: string };
  };
  if (body.messaging_product !== "whatsapp" || body.recipient_type !== "individual" || body.type !== "text" ||
      !body.text?.body || ("recipient" in body) === ("to" in body)) rejectHttp();
  const via = "recipient" in body ? "recipient" : "to";
  const target = body[via];
  if (typeof target !== "string" || (via === "to" ? !/^990[0-9]{9}$/u.test(target) :
    target !== maxId && !/^BR\.Fixture[a-f0-9]{32}$/u.test(target))) rejectHttp();
  const id = externalId();
  posts.push({ tenantId: f.tenantId, phone: key, id, via, target });
  if (timeout) return Promise.reject(new Error("Timeout sintético depois da reserva"));
  return Promise.resolve(Response.json({ messaging_product: "whatsapp", messages: [{ id }] }));
}

async function account(): Promise<Account> {
  const uuid = randomUUID();
  const t = await prisma.tenant.create({ data: { name: "BSUID sintético", slug: "bsuid-" + uuid } });
  const u = await prisma.user.create({ data: { email: uuid + "@example.test", fullName: "Operador", passwordHash: "fixture-only" } });
  await prisma.membership.create({ data: { tenantId: t.id, userId: u.id, role: "OWNER" } });
  const f = { tenantId: t.id, operator: u.id, waba: String(++counter), phone: String(++counter), token: "fixture-only-token-" + uuid };
  accounts.set("Bearer " + f.token, f);
  await api.connect({ tenantId: t.id, userId: u.id, role: "OWNER" },
    { businessAccountId: f.waba, phoneNumberId: f.phone, accessToken: f.token });
  return f;
}
function intent(f: Account, conversationId: string, requestId = randomUUID()) {
  return { tenantId: f.tenantId, conversationId, userId: f.operator, sender: "HUMAN" as const, requestId, body: "Resposta sintética" };
}
function hook(f: Account, value: object, waba = f.waba) {
  return Buffer.from(JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: waba, changes: [{
    field: "messages", value: { metadata: { phone_number_id: f.phone }, ...value },
  }] }] }));
}
async function deliver(payload: Buffer, signed = payload) {
  const hmac = createHmac("sha256", "fixture-only-meta-app-secret").update(signed).digest("hex");
  const get = (name: string) => name === "x-hub-signature-256" ? "sha256=" + hmac : undefined;
  let result: unknown;
  const response = { status: (n: number) => { expect(n).toBe(200); return response; }, json: (body: unknown) => { result = body; } };
  await controller.receiveWebhook({ body: payload, get } as unknown as ApiRequest, response as unknown as ApiResponse);
  return result;
}
const envelope = (id: string, fields: object, contacts: object[] = []) => ({
  messages: [{ id, type: "text", text: { body: "Pergunta sintética" }, ...fields }], ...(contacts.length ? { contacts } : {}),
});
const eventFor = (f: Account, externalEventId: string) => prisma.webhookEvent.findUniqueOrThrow({
  where: { tenantId_externalEventId: { tenantId: f.tenantId, externalEventId } },
});
async function finish(f: Account, externalEventId: string, failure = false) {
  const stored = await eventFor(f, externalEventId);
  const job = await getWebhookQueue().getJob(stored.id);
  if (!events || !job) throw new Error("Fila ou evento ausente");
  const done = job.waitUntilFinished(events, 65_000);
  if (failure) {
    await expect(done).rejects.toThrow("Webhook processing failed");
    expect(await job.getState()).toBe("failed");
  } else {
    await done;
    expect(await job.getState()).toBe("completed");
  }
  const row = await eventFor(f, externalEventId);
  expect(row.status).toBe(failure ? "FAILED" : "PROCESSED");
  if (failure) expect(row.attempts).toBe(5);
  return row;
}
async function push(f: Account, fields: object, contacts: object[] = [], id = externalId(), failure = false) {
  expect(await deliver(hook(f, envelope(id, fields, contacts)))).toEqual({ received: true, accepted: 1, ignored: 0 });
  return finish(f, "message:" + id, failure);
}
async function receipt(f: Account, id: string, status: string, ids: object, failure = false) {
  const timestamp = String(1700000000 + ++counter);
  expect(await deliver(hook(f, { statuses: [{ id, status, timestamp, ...ids }] }))).toMatchObject({ accepted: 1 });
  await finish(f, ["status", id, status, timestamp].join(":"), failure);
}
async function first(f: Account, fields: object, contacts: object[] = [], id = externalId()) {
  await push(f, fields, contacts, id);
  const entry = await prisma.message.findUniqueOrThrow({
    where: { tenantId_externalMessageId: { tenantId: f.tenantId, externalMessageId: id } },
    include: { conversation: { include: { contact: true } } },
  });
  expect(entry.direction).toBe("INBOUND");
  return entry.conversation;
}
const contactsFor = (f: Account) => prisma.contact.findMany({ where: { tenantId: f.tenantId } });
async function startWorker() {
  if (worker) throw new Error("Worker duplicado");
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

beforeAll(async () => {
  // The runner starts a second test process only after validating all nine V1 results.
  if (process.env.ATENDEIA_WA_SUITE !== "bsuid" || !nonce || !/^[a-f0-9]{32}$/u.test(nonce)) throw new Error("Execução V1.1 ausente");
  if (process.env.DATABASE_URL !== "postgresql://wa_fixture:wa_fixture_only@wa-postgres:5432/atendeia_wa_isolated" ||
      process.env.REDIS_URL !== redisUrl) throw new Error("Destinos fora da rede isolada");
  const identity = await prisma.$queryRaw<Array<{ nonce: string; database: string; owner: string }>>`
    SELECT i.nonce, current_database() AS database, current_user AS owner
    FROM wa_harness.identity i INNER JOIN wa_harness.bsuid_gate g ON i.nonce = g.nonce
  `;
  expect(identity).toEqual([{ nonce, database: "atendeia_wa_isolated", owner: "wa_fixture" }]);
  const probe = new Redis(redisUrl, { lazyConnect: true, maxRetriesPerRequest: 1 });
  try {
    await probe.connect();
    expect(await probe.mget("wa:harness:identity", "wa:harness:bsuid")).toEqual([nonce, nonce]);
  } finally { probe.disconnect(); }
  expect(await prisma.contact.count({ where: { whatsappBsuid: { not: null } } })).toBe(0);
  expect(await prisma.tenant.count({ where: { slug: { startsWith: "bsuid-" } } })).toBe(0);
  vi.stubGlobal("fetch", meta);
  await connectRedis();
  const queue = getWebhookQueue();
  await queue.waitUntilReady();
  expect(await queue.isPaused()).toBe(false);
  expect(await queue.getJobCountByTypes("active", "delayed", "waiting", "failed", "waiting-children", "prioritized")).toBe(0);
  eventsRedis = new Redis(redisUrl, { maxRetriesPerRequest: null });
  events = new QueueEvents("whatsapp-webhooks", { connection: eventsRedis });
  await events.waitUntilReady();
  await startWorker();
});
beforeEach(() => { posts.length = 0; accounts.clear(); timeout = false; });
afterEach(() => { vi.restoreAllMocks(); expect(unexpected).toBe(0); });
afterAll(async () => {
  try { await stopWorker(); } finally {
    try { await events?.close(); } finally {
      eventsRedis?.disconnect();
      try { await closeQueues(); } finally {
        try { await disconnectRedis(); } finally { await disconnectDatabase(); vi.unstubAllGlobals(); }
      }
    }
  }
});

describe("WhatsApp V1.1 com BSUID, fila e banco descartáveis", () => {
  it("B01 · Assinatura inválida e WABA divergente impedem a entrada", async () => {
    const a = await account(), value = envelope(externalId(), { from_user_id: userId() });
    const raw = hook(a, value);
    await expect(deliver(Buffer.concat([raw, Buffer.from(" ")]), raw)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await deliver(hook(a, value, "777777"))).toEqual({ received: true, accepted: 0, ignored: 1 });
    expect(await prisma.webhookEvent.count({ where: { tenantId: a.tenantId } })).toBe(0);
    expect(await contactsFor(a)).toHaveLength(0);
    expect(posts).toHaveLength(0);
  });

  it("B02 · BSUID de 131 caracteres sem telefone recebe resposta humana por recipient", async () => {
    const a = await account();
    const c = await first(a, { from_user_id: maxId }, [{ user_id: maxId, wa_id: tel(), profile: { name: "Pessoa sintética" } }]);
    expect(maxId).toHaveLength(131);
    expect(c).toMatchObject({ status: "WAITING_HUMAN", needsHumanReason: "AI_DISABLED", contact: {
      tenantId: a.tenantId, whatsappBsuid: maxId, whatsappBsuidWabaId: a.waba, whatsappUserId: null,
      phoneE164: null, whatsappIdentityReview: false, displayName: "Pessoa sintética",
    } });
    const result = await outbound.send(intent(a, c.id));
    expect(result?.status).toBe("SENT");
    expect(posts).toEqual([{ tenantId: a.tenantId, phone: a.phone, id: result?.externalMessageId, via: "recipient", target: maxId }]);
  });

  it("B03 · Perfil único sem número mantém a caixa das letras e distingue dois códigos", async () => {
    const a = await account(), code = "BR.Fixture" + "a".repeat(32), other = code.slice(0, -1) + "A";
    const c = await first(a, {}, [{ user_id: code }]);
    const d = await first(a, { from_user_id: other });
    expect(c.contactId).not.toBe(d.contactId);
    const rows = await contactsFor(a);
    expect(rows.map(r => r.whatsappBsuid).sort()).toEqual([code, other].sort());
    expect(rows.every(r => r.whatsappUserId === null && r.phoneE164 === null)).toBe(true);
    expect(posts).toHaveLength(0);
  });

  it("B04 · Duas entradas concorrentes e uma repetição criam uma ficha e duas mensagens", async () => {
    const a = await account(), bsuid = userId(), ids = [externalId(), externalId()];
    await stopWorker();
    const payloads = ids.map(id => hook(a, envelope(id, { from_user_id: bsuid })));
    await Promise.all([...payloads, payloads[0]!].map(buf => deliver(buf)));
    await startWorker();
    const saved = await Promise.all(ids.map(id => finish(a, "message:" + id)));
    expect(saved.every(e => e.attempts === 1)).toBe(true);
    expect(await deliver(payloads[0]!)).toMatchObject({ accepted: 0, ignored: 1 });
    expect(await contactsFor(a)).toHaveLength(1);
    const where = { tenantId: a.tenantId };
    expect(await prisma.conversation.count({ where })).toBe(1);
    expect(await prisma.webhookEvent.count({ where })).toBe(2);
    expect(await prisma.message.count({ where: { ...where, direction: "INBOUND", externalMessageId: { in: ids } } })).toBe(2);
    expect(posts).toHaveLength(0);
  });

  it("B05 · Telefone legado recebe BSUID comprovado e passa de to para recipient", async () => {
    const a = await account(), from = tel(), bsuid = userId();
    const c = await first(a, { from });
    expect((await outbound.send(intent(a, c.id)))?.status).toBe("SENT");
    const d = await first(a, { from }, [{ wa_id: from, user_id: bsuid }]);
    expect(d.id).toBe(c.id);
    expect(d.contact).toMatchObject({ id: c.contactId, whatsappUserId: from, phoneE164: "+" + from, whatsappBsuid: bsuid });
    expect((await outbound.send(intent(a, d.id)))?.status).toBe("SENT");
    expect(posts.map(p => [p.via, p.target])).toEqual([["to", from], ["recipient", bsuid]]);
    expect(await contactsFor(a)).toHaveLength(1);
  });

  it("B06 · BSUID recebe o número explícito sem perder a conversa nem a prioridade", async () => {
    const a = await account(), bsuid = userId(), from = tel();
    const c = await first(a, { from_user_id: bsuid });
    const d = await first(a, { from_user_id: bsuid, from });
    expect(d).toMatchObject({ id: c.id, contactId: c.contactId, contact: { whatsappUserId: from, phoneE164: "+" + from, whatsappBsuid: bsuid } });
    await outbound.send(intent(a, c.id));
    expect(posts).toMatchObject([{ via: "recipient", target: bsuid }]);
    expect(await contactsFor(a)).toHaveLength(1);
  });

  it("B07 · Mesmo BSUID e mesma operação em duas empresas mantêm históricos e tokens separados", async () => {
    const a = await account(), b = await account(), bsuid = userId(), request = randomUUID();
    const [ca, cb] = await Promise.all([first(a, { from_user_id: bsuid }), first(b, { from_user_id: bsuid })]);
    expect(ca.contactId).not.toBe(cb.contactId);
    expect(ca.contact.whatsappBsuidWabaId).toBe(a.waba);
    expect(cb.contact.whatsappBsuidWabaId).toBe(b.waba);
    await expect(outbound.send(intent(b, ca.id))).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(posts).toHaveLength(0);
    const [ma, mb] = await Promise.all([outbound.send(intent(a, ca.id, request)), outbound.send(intent(b, cb.id, request))]);
    expect(ma?.status).toBe("SENT"); expect(mb?.status).toBe("SENT");
    expect(ma?.id).not.toBe(mb?.id);
    expect(posts).toHaveLength(2);
    for (const f of [a, b]) expect(posts).toContainEqual(expect.objectContaining({
      tenantId: f.tenantId, phone: f.phone, via: "recipient", target: bsuid,
    }));
    await receipt(b, ma!.externalMessageId!, "read", { recipient_user_id: bsuid });
    expect((await prisma.message.findUniqueOrThrow({ where: { id: ma!.id } })).status).toBe("SENT");
  });

  it("B08 · Colisão de duas fichas falha após as tentativas e preserva os dois históricos", async () => {
    const a = await account(), bsuid = userId(), from = tel();
    const c = await first(a, { from_user_id: bsuid }), d = await first(a, { from });
    await push(a, { from, from_user_id: bsuid }, [], externalId(), true);
    const rows = await contactsFor(a);
    expect(rows).toHaveLength(2);
    expect(rows).toContainEqual(expect.objectContaining({ id: c.contactId, whatsappBsuid: bsuid, whatsappUserId: null }));
    expect(rows).toContainEqual(expect.objectContaining({ id: d.contactId, whatsappBsuid: null, whatsappUserId: from }));
    for (const conversationId of [c.id, d.id]) {
      expect(await prisma.message.count({ where: { tenantId: a.tenantId, conversationId } })).toBe(1);
    }
    expect(posts).toHaveLength(0);
  });

  it("B09 · Troca de BSUID suspende envio e mantém o histórico com o vínculo anterior", async () => {
    const a = await account(), old = userId(), next = userId();
    const c = await first(a, { from_user_id: old });
    const event = await push(a, { type: "system", from_user_id: next,
      system: { type: "user_changed_user_id", previous_user_id: old, user_id: next } });
    expect(await contactsFor(a)).toMatchObject([{ id: c.contactId, whatsappBsuid: old, whatsappIdentityReview: true }]);
    expect(await prisma.auditLog.count({ where: { tenantId: a.tenantId, resourceId: event.id, action: "whatsapp.identity_review_required" } })).toBe(1);
    await expect(outbound.send(intent(a, c.id))).rejects.toMatchObject({ code: "WHATSAPP_IDENTITY_REVIEW" });
    const d = await first(a, { from_user_id: next });
    expect(d.id).not.toBe(c.id); expect(d.contactId).not.toBe(c.contactId);
    expect(await prisma.message.count({ where: { conversationId: c.id } })).toBe(1);
    expect(posts).toHaveLength(0);
  });

  it("B10 · Troca de número bloqueia a ficha legada sem copiar dados para outro número", async () => {
    const a = await account(), from = tel();
    const c = await first(a, { from });
    await push(a, { type: "system", from, system: { type: "user_changed_number", wa_id: tel() } });
    expect(await contactsFor(a)).toMatchObject([{ id: c.contactId, whatsappUserId: from, whatsappIdentityReview: true }]);
    await expect(outbound.send(intent(a, c.id))).rejects.toMatchObject({ code: "WHATSAPP_IDENTITY_REVIEW" });
    expect(await prisma.message.count({ where: { tenantId: a.tenantId, direction: "OUTBOUND" } })).toBe(0);
    expect(posts).toHaveLength(0);
  });

  it("B11 · Recibo positivo vincula o BSUID e recibos tardios não revertem READ", async () => {
    const a = await account(), from = tel(), bsuid = userId();
    const c = await first(a, { from });
    const sent = await outbound.send(intent(a, c.id));
    expect(sent?.status).toBe("SENT");
    const ext = sent!.externalMessageId!;
    await receipt(a, ext, "read", { recipient_user_id: bsuid, recipient_id: from });
    for (const state of ["delivered", "failed", "sent"]) await receipt(a, ext, state, { recipient_user_id: bsuid });
    expect(await contactsFor(a)).toMatchObject([{ id: c.contactId, whatsappBsuid: bsuid, whatsappBsuidWabaId: a.waba }]);
    expect((await prisma.message.findUniqueOrThrow({ where: { id: sent!.id } })).status).toBe("READ");
    await outbound.send(intent(a, c.id));
    expect(posts.map(p => [p.via, p.target])).toEqual([["to", from], ["recipient", bsuid]]);
  });

  it("B12 · Recibo de falha sem contacts não vincula outro identificador nem reenvia", async () => {
    const a = await account(), bsuid = userId();
    const c = await first(a, { from_user_id: bsuid });
    const sent = await outbound.send(intent(a, c.id));
    expect(sent?.status).toBe("SENT");
    await receipt(a, sent!.externalMessageId!, "failed", { recipient_user_id: bsuid, recipient_id: tel() });
    expect((await prisma.message.findUniqueOrThrow({ where: { id: sent!.id } })).status).toBe("FAILED");
    expect(await contactsFor(a)).toMatchObject([{ whatsappBsuid: bsuid, whatsappUserId: null, phoneE164: null }]);
    expect(posts).toHaveLength(1);
  });

  it("B13 · Destinatário incompatível não altera a entrega nem a identidade", async () => {
    const a = await account(), bsuid = userId();
    const c = await first(a, { from_user_id: bsuid });
    const sent = await outbound.send(intent(a, c.id));
    expect(sent?.status).toBe("SENT");
    await receipt(a, sent!.externalMessageId!, "read", { recipient_user_id: userId() }, true);
    expect((await prisma.message.findUniqueOrThrow({ where: { id: sent!.id } })).status).toBe("SENT");
    expect(await contactsFor(a)).toMatchObject([{ whatsappBsuid: bsuid, whatsappUserId: null }]);
    expect(posts).toHaveLength(1);
  });

  it("B14 · Timeout com dois identificadores preserva a reserva e impede fallback ao telefone", async () => {
    const a = await account(), bsuid = userId();
    const c = await first(a, { from: tel(), from_user_id: bsuid });
    const op = intent(a, c.id);
    timeout = true;
    const reserved = await outbound.send(op);
    timeout = false;
    expect(reserved).toMatchObject({ status: "QUEUED", externalMessageId: null });
    const retry = await new WhatsAppOutboundService().send(op);
    expect(retry).toMatchObject({ id: reserved!.id, status: "QUEUED", externalMessageId: null });
    expect(posts).toMatchObject([{ via: "recipient", target: bsuid }]);
    expect(await prisma.message.count({ where: { conversationId: c.id, direction: "OUTBOUND" } })).toBe(1);
    expect(await prisma.auditLog.count({ where: { tenantId: a.tenantId, action: "whatsapp.delivery_unconfirmed", resourceId: reserved!.id } })).toBe(1);
  });

  it("B15 · Retomada por worker novo com IA simulada não duplica a reserva por BSUID", async () => {
    const a = await account(), bsuid = userId(), id = externalId();
    const answer = vi.spyOn(AiService.prototype, "answer").mockResolvedValue({
      answer: "Resposta sintética", confidence: 1, canAnswer: true, needsHuman: false, reason: "FIXTURE",
    });
    const c = await first(a, { from_user_id: bsuid }, [], id);
    const event = await eventFor(a, "message:" + id);
    expect(answer).toHaveBeenCalledTimes(1);
    expect(posts).toMatchObject([{ via: "recipient", target: bsuid }]);
    await stopWorker();
    const queue = getWebhookQueue(), job = await queue.getJob(event.id);
    if (!job || await job.getState() !== "completed") throw new Error("Primeira tentativa ausente");
    // Model a crash after a durable send, before the event was marked complete.
    await prisma.webhookEvent.update({ where: { id: event.id }, data: { status: "PROCESSING", processedAt: null } });
    await job.retry("completed");
    await startWorker();
    expect((await finish(a, "message:" + id)).attempts).toBe(2);
    expect(answer).toHaveBeenCalledTimes(1);
    expect(posts).toHaveLength(1);
    expect(await prisma.message.count({ where: { conversationId: c.id } })).toBe(2);
    expect(await prisma.message.count({ where: { conversationId: c.id, sender: "AI", status: "SENT" } })).toBe(1);
  });

  it("B16 · Restrições reais impedem fichas vazias, vínculos inválidos e duplicação", async () => {
    const a = await account(), bsuid = userId();
    const db = new pg.Client({ connectionString: "postgresql://wa_fixture:wa_fixture_only@wa-postgres:5432/atendeia_wa_isolated" });
    await db.connect();
    try {
      const insert = (phone: string | null, code: string | null, waba: string | null, e164: string | null = null) =>
        db.query('INSERT INTO "Contact" ("id","tenantId","whatsappUserId","whatsappBsuid","whatsappBsuidWabaId","phoneE164","updatedAt") VALUES ($1,$2,$3,$4,$5,$6,NOW())',
          [randomUUID(), a.tenantId, phone, code, waba, e164]);
      await expect(insert(null, null, null)).rejects.toMatchObject({ code: "23514", constraint: "Contact_whatsapp_identity_required" });
      await expect(insert(null, bsuid, null)).rejects.toMatchObject({ code: "23514", constraint: "Contact_whatsapp_bsuid_pair" });
      await expect(insert(null, "invalid", a.waba)).rejects.toMatchObject({ code: "23514", constraint: "Contact_whatsapp_bsuid_format" });
      await expect(insert(null, bsuid, "waba")).rejects.toMatchObject({ code: "23514", constraint: "Contact_whatsapp_bsuid_waba_format" });
      await expect(insert(tel(), bsuid, a.waba, "+" + tel())).rejects.toMatchObject({ code: "23514", constraint: "Contact_whatsapp_phone_when_linked" });
      await expect(insert(null, maxId + "X", a.waba)).rejects.toMatchObject({ code: "22001" });
      expect((await insert(null, bsuid, a.waba)).rowCount).toBe(1);
      await expect(insert(null, bsuid, a.waba)).rejects.toMatchObject({ code: "23505", constraint: "Contact_tenantId_whatsappBsuid_key" });
      expect(await contactsFor(a)).toHaveLength(1);
      expect(posts).toHaveLength(0);
    } finally { await db.end(); }
  });
});
