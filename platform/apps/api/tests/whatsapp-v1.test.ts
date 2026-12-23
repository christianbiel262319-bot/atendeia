import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { createHmac } from "node:crypto";
import type { Request, Response as ExpressResponse } from "express";
import type { Redis } from "ioredis";

const mocks = vi.hoisted(() => {
  const db = {
    $queryRaw: vi.fn(), $transaction: vi.fn(),
    tenant: { findUnique: vi.fn() },
    membership: { findUnique: vi.fn() },
    whatsAppConnection: { findUnique: vi.fn(), findMany: vi.fn(), create: vi.fn(), update: vi.fn() },
    tenantSecret: { upsert: vi.fn(), findFirst: vi.fn() },
    webhookEvent: { createMany: vi.fn(), findUniqueOrThrow: vi.fn(), findFirst: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    conversation: { findFirst: vi.fn(), findFirstOrThrow: vi.fn(), create: vi.fn(), updateMany: vi.fn() },
    contact: { findMany: vi.fn(), create: vi.fn(), update: vi.fn(), findFirst: vi.fn(), updateMany: vi.fn() },
    message: { findFirst: vi.fn(), findFirstOrThrow: vi.fn(), findUnique: vi.fn(), create: vi.fn(), update: vi.fn(), updateMany: vi.fn(), findMany: vi.fn() },
    auditLog: { create: vi.fn() },
  };
  return {
    db, fetch: vi.fn(), add: vi.fn(), ai: vi.fn(), publish: vi.fn(),
    env: { EXTERNAL_INTEGRATIONS_ENABLED: true, META_APP_SECRET: "fictitious-meta-app-secret", WHATSAPP_WEBHOOK_VERIFY_TOKEN: "fictitious-verify-token",
      META_GRAPH_API_VERSION: "v26.0", SECRETS_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"), LOG_LEVEL: "silent" },
  };
});
vi.mock("../src/infra/database/prisma.js", () => ({ prisma: mocks.db }));
vi.mock("../src/config/env.js", () => ({ env: mocks.env }));
vi.mock("../src/infra/queues/queues.js", () => ({ getWebhookQueue: () => ({ add: mocks.add }) }));
vi.mock("../src/modules/ai/ai.service.js", () => ({ AiService: class { answer = mocks.ai; } }));
vi.mock("../src/infra/realtime/pubsub.js", () => ({ publishTenantEvent: mocks.publish }));
import { WhatsAppController } from "../src/modules/whatsapp/whatsapp.controller.js";
import { CrmService } from "../src/modules/crm/crm.service.js";
import { WhatsAppService } from "../src/modules/whatsapp/whatsapp.service.js";
import { WhatsAppOutboundService } from "../src/modules/whatsapp/outbound.service.js";
import { outboundIntentId } from "../src/modules/whatsapp/whatsapp-scope.js";
import { MetaWhatsAppClient } from "../src/modules/whatsapp/meta.client.js";
import { nextOutboundStatus } from "../src/modules/whatsapp/delivery-status.js";
import { processWebhookJob } from "../src/workers/whatsapp-webhook.worker.js";
import { encryptSecret } from "../src/core/security/crypto.js";
import { humanMessageSchema } from "../src/modules/conversations/conversation.schemas.js";

const a = "11111111-1111-4111-8111-111111111111";
const b = "22222222-2222-4222-8222-222222222222";
const eventId = "33333333-3333-4333-8333-333333333333";
const convId = "44444444-4444-4444-8444-444444444444";
const requestId = "55555555-5555-4555-8555-555555555555";
const phone = "100001";
const waba = "200001";
const to = "5500000000001";
const token = "fictitious-token-for-simulation";
const ctx = { tenantId: a, userId: "owner-a", role: "OWNER" as const };
const human = { tenantId: a, conversationId: convId, body: "Olá", sender: "HUMAN" as const, userId: "owner-a", requestId };
const ai = { tenantId: a, conversationId: convId, body: "Olá", sender: "AI" as const,
  webhookEventId: eventId, attempt: 1, phoneNumberId: phone, businessAccountId: waba, to,
  ai: { confidence: 0.9, canAnswer: true, needsHuman: false, reason: "OK" } };
type Connection = { id: string; tenantId: string; phoneNumberId: string; businessAccountId: string; accessTokenSecretId: string; status: string; tenant: { status: string } };
const connection: Connection = { id: "conn", tenantId: a, phoneNumberId: phone, businessAccountId: waba,
  accessTokenSecretId: "secret-a", status: "CONNECTED", tenant: { status: "ACTIVE" } };
type Contact = {
  id: string; tenantId: string; whatsappUserId: string | null; phoneE164: string | null;
  whatsappBsuid: string | null; whatsappBsuidWabaId: string | null; whatsappIdentityReview: boolean;
  displayName?: string;
};
const phoneContact: Contact = { id: "contact-a", tenantId: a, whatsappUserId: to, phoneE164: "+" + to,
  whatsappBsuid: null, whatsappBsuidWabaId: null, whatsappIdentityReview: false };
let contacts: Contact[];
type Conversation = { id: string; status: string; assignedMembershipId: string | null; contact: Contact };
type SimMessage = { id: string; tenantId: string; conversationId: string; status: string; sender: string; direction: string; body: string; externalMessageId?: string; providerPayloadHash?: string };
let connections: Connection[];
let conversation: Conversation;
let messages: Map<string, SimMessage>;
let event: { id: string; tenantId: string; eventType: string; status: string; attempts: number; externalEventId: string; payload: unknown };
const payload = { _atendeiaBusinessAccountId: waba, metadata: { phone_number_id: phone }, messages: [{ id: "wamid.test", from: to, type: "text", text: { body: "Olá?" } }] };
const simulatedRedis = {} as Redis; // publishTenantEvent is mocked, no Redis connection.
const webhookJob = { data: { tenantId: a, webhookEventId: eventId }, id: eventId };
const providerPosts = () => mocks.fetch.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === "POST");

beforeEach(() => {
  vi.resetAllMocks();
  mocks.env.EXTERNAL_INTEGRATIONS_ENABLED = true;
  connections = [structuredClone(connection)];
  conversation = { id: convId, status: "OPEN", assignedMembershipId: null, contact: { ...phoneContact } };
  contacts = [conversation.contact];
  messages = new Map();
  event = { id: eventId, tenantId: a, eventType: "message", status: "RECEIVED", attempts: 0, externalEventId: "message:wamid.test", payload: structuredClone(payload) };
  // A serialized, in-memory transaction double. This exercises the application
  // guards and failure paths, not PostgreSQL advisory-lock implementation.
  let tail = Promise.resolve<unknown>(undefined);
  mocks.db.$transaction.mockImplementation((run: (db: typeof mocks.db) => Promise<unknown>) => {
    const next = tail.then(() => run(mocks.db));
    tail = next.catch(() => undefined);
    return next;
  });
  mocks.db.tenant.findUnique.mockResolvedValue({ status: "ACTIVE" });
  mocks.db.membership.findUnique.mockResolvedValue({ id: "member-a", active: true, role: "OWNER" });
  mocks.db.whatsAppConnection.findUnique.mockImplementation(({ where }: { where: { phoneNumberId: string } }) =>
    connections.find(c => c.phoneNumberId === where.phoneNumberId) ?? null);
  mocks.db.whatsAppConnection.findMany.mockImplementation(({ where }: { where: { tenantId: string } }) =>
    connections.filter(c => c.tenantId === where.tenantId).slice(0, 2));
  mocks.db.whatsAppConnection.create.mockImplementation(({ data }: { data: Connection }) => {
    const c = { ...data, id: "new-conn", tenant: { status: "ACTIVE" } };
    connections.push(c); return c;
  });
  mocks.db.whatsAppConnection.update.mockImplementation(({ where, data }: { where: { id: string; tenantId: string }; data: Partial<Connection> }) => {
    const c = connections.find(c => c.id === where.id && c.tenantId === where.tenantId);
    if (!c) throw Error("missing");
    Object.assign(c, data); return c;
  });
  mocks.db.tenantSecret.upsert.mockResolvedValue({ id: "new-secret" });
  mocks.db.tenantSecret.findFirst.mockResolvedValue({ ciphertext: encryptSecret(token) });
  mocks.db.conversation.findFirst.mockImplementation(({ where }: { where: { tenantId: string; id?: string } }) =>
    where.tenantId === a && (!where.id || where.id === convId) ? { ...conversation } : null);
  mocks.db.conversation.findFirstOrThrow.mockImplementation(() => ({ ...conversation }));
  mocks.db.conversation.updateMany.mockImplementation(({ where, data }: { where: { tenantId: string; status?: string; assignedMembershipId?: string | null }; data: Partial<Conversation> }) => {
    if (where.tenantId !== a || (where.status && where.status !== conversation.status) ||
        (where.assignedMembershipId !== undefined && where.assignedMembershipId !== conversation.assignedMembershipId)) return { count: 0 };
    Object.assign(conversation, data); return { count: 1 };
  });
  mocks.db.contact.findMany.mockImplementation(({ where }: { where: { tenantId: string; OR: Partial<Contact>[] } }) =>
    contacts.filter(c => c.tenantId === where.tenantId && where.OR.some(key =>
      (key.whatsappUserId && key.whatsappUserId === c.whatsappUserId) || (key.whatsappBsuid && key.whatsappBsuid === c.whatsappBsuid))));
  mocks.db.contact.update.mockImplementation(({ where, data }: { where: Partial<Contact>; data: Partial<Contact> }) => {
    const current = contacts.find(c => c.id === where.id && c.tenantId === where.tenantId &&
      c.whatsappUserId === where.whatsappUserId && c.whatsappBsuid === where.whatsappBsuid &&
      (where.whatsappIdentityReview === undefined || where.whatsappIdentityReview === c.whatsappIdentityReview));
    if (!current) throw Error("Contact changed");
    return Object.assign(current, data);
  });
  mocks.db.contact.create.mockImplementation(({ data }: { data: Partial<Contact> }) => {
    const contact = { ...phoneContact, id: "contact-new", whatsappUserId: null, phoneE164: null, ...data };
    contacts.push(contact);
    conversation.contact = contact;
    return contact;
  });
  mocks.db.message.updateMany.mockImplementation(({ where, data }: { where: Partial<SimMessage>; data: Partial<SimMessage> }) => {
    const msg = messages.get(where.id ?? "");
    if (!msg || msg.tenantId !== where.tenantId || msg.status !== where.status || msg.direction !== where.direction) return { count: 0 };
    Object.assign(msg, data);
    return { count: 1 };
  });
  mocks.db.message.findFirst.mockImplementation(({ where }: { where: { id: string; tenantId: string } }) => {
    const msg = messages.get(where.id); return msg?.tenantId === where.tenantId ? { ...msg } : null;
  });
  mocks.db.message.findFirstOrThrow.mockImplementation(({ where }: { where: { id: string; tenantId: string } }) => {
    const msg = messages.get(where.id); if (!msg || msg.tenantId !== where.tenantId) throw Error("missing"); return { ...msg };
  });
  mocks.db.message.findUnique.mockImplementation(({ where }: { where: { tenantId_externalMessageId: { tenantId: string; externalMessageId: string } } }) => {
    const w = where.tenantId_externalMessageId;
    const msg = [...messages.values()].find(m => m.tenantId === w.tenantId && m.externalMessageId === w.externalMessageId);
    return msg ? { ...msg, conversation } : null;
  });
  mocks.db.message.create.mockImplementation(({ data }: { data: SimMessage }) => {
    const msg = { ...data, id: data.id ?? "inbound-" + String(messages.size) }; if (messages.has(msg.id)) throw Error("duplicate");
    messages.set(msg.id, msg); return { ...msg };
  });
  mocks.db.message.update.mockImplementation(({ where, data }: { where: { id: string; tenantId: string }; data: Partial<SimMessage> }) => {
    const m = messages.get(where.id); if (!m || m.tenantId !== where.tenantId) throw Error("missing");
    Object.assign(m, data); return { ...m };
  });
  mocks.db.message.findMany.mockResolvedValue([]);
  mocks.db.webhookEvent.findFirst.mockImplementation(({ where }: { where: { id: string; tenantId: string; status?: string; attempts?: number } }) =>
    where.id === event.id && where.tenantId === event.tenantId && (!where.status || where.status === event.status)
      && (where.attempts === undefined || where.attempts === event.attempts) ? { ...event } : null);
  mocks.db.webhookEvent.update.mockImplementation(({ data }: { data: { status: string; attempts: { increment: number } } }) => {
    event.status = data.status; event.attempts += data.attempts.increment; return { ...event };
  });
  mocks.db.webhookEvent.updateMany.mockImplementation(({ where, data }: { where: { tenantId: string; attempts: number }; data: { status: string } }) => {
    if (where.tenantId !== event.tenantId || where.attempts !== event.attempts) return { count: 0 };
    event.status = data.status; return { count: 1 };
  });
  mocks.db.webhookEvent.createMany.mockResolvedValue({ count: 1 });
  mocks.db.webhookEvent.findUniqueOrThrow.mockResolvedValue({ id: eventId, status: "RECEIVED" });
  mocks.ai.mockResolvedValue({ answer: "Resposta simulada", confidence: 0.9, canAnswer: true, needsHuman: false, reason: "OK" });
  mocks.fetch.mockImplementation((url: URL, init: RequestInit) => {
    if (url.hostname !== "graph.facebook.com") throw new Error("external request blocked by test");
    if (init.method === "POST") return Promise.resolve(Response.json({ messages: [{ id: "wamid.outbound" }] }));
    if (url.pathname.endsWith("/phone_numbers")) return Promise.resolve(Response.json({ data: [{ id: phone }, { id: "100002" }] }));
    return Promise.resolve(Response.json({ id: url.pathname.split("/").at(-1), display_phone_number: "test-only" }));
  });
  vi.stubGlobal("fetch", mocks.fetch);
});
afterEach(() => vi.unstubAllGlobals());

describe("conexão e escopo do WhatsApp", () => {
  it("bloqueia integração desativada antes de consultar provider ou alterar dados", async () => {
    mocks.env.EXTERNAL_INTEGRATIONS_ENABLED = false;
    await expect(new WhatsAppService().connect(ctx, { phoneNumberId: phone, businessAccountId: waba, accessToken: token })).rejects.toMatchObject({ code: "WHATSAPP_DISABLED" });
    await expect(new WhatsAppOutboundService().send(human)).rejects.toMatchObject({ code: "WHATSAPP_DISABLED" });
    expect(mocks.fetch).not.toHaveBeenCalled(); expect(mocks.db.$transaction).not.toHaveBeenCalled();
  });
  it("bloqueia outro tenant antes de fazer GET", async () => {
    await expect(new WhatsAppService().connect({ ...ctx, tenantId: b }, { phoneNumberId: phone, businessAccountId: waba, accessToken: token })).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(mocks.fetch).not.toHaveBeenCalled(); expect(mocks.db.tenantSecret.upsert).not.toHaveBeenCalled();
  });
  it("duas tentativas concorrentes do mesmo número só permitem uma empresa", async () => {
    connections = [];
    const input = { phoneNumberId: phone, businessAccountId: waba, accessToken: token };
    const outcomes = await Promise.allSettled([new WhatsAppService().connect(ctx, input), new WhatsAppService().connect({ ...ctx, tenantId: b }, input)]);
    expect(outcomes.filter(o => o.status === "fulfilled")).toHaveLength(1);
    expect(connections).toHaveLength(1);
    expect(mocks.db.tenantSecret.upsert).toHaveBeenCalledTimes(1);
    expect(mocks.db.$queryRaw).toHaveBeenCalledTimes(4);
  });
  it("segundo número não troca o token existente", async () => {
    await expect(new WhatsAppService().connect(ctx, { phoneNumberId: "100002", businessAccountId: waba, accessToken: token })).rejects.toMatchObject({ code: "WHATSAPP_SINGLE_NUMBER_REQUIRED" });
    expect(mocks.db.tenantSecret.upsert).not.toHaveBeenCalled(); expect(connections).toHaveLength(1);
  });
  it("conta comercial divergente é rejeitada antes de gravar", async () => {
    mocks.fetch.mockResolvedValueOnce(Response.json({ id: phone })).mockResolvedValueOnce(Response.json({ data: [{ id: "900001" }] }));
    await expect(new WhatsAppService().connect(ctx, { phoneNumberId: phone, businessAccountId: waba, accessToken: token })).rejects.toMatchObject({ code: "META_NUMBER_WABA_MISMATCH" });
    expect(mocks.db.tenantSecret.upsert).not.toHaveBeenCalled();
  });
  it("pagina reconstruindo URL confiável, sem seguir redirecionamento", async () => {
    mocks.fetch.mockResolvedValueOnce(Response.json({ data: [], paging: { next: "https://untrusted.invalid/?token=DO_NOT_FOLLOW", cursors: { after: "cursor-ficticio" } } }))
      .mockResolvedValueOnce(Response.json({ data: [{ id: phone }] }));
    await new MetaWhatsAppClient().assertPhoneInBusinessAccount(phone, waba, token);
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
    const [url, options] = mocks.fetch.mock.calls[1] as [URL, RequestInit];
    expect(url.hostname).toBe("graph.facebook.com"); expect(url.searchParams.get("after")).toBe("cursor-ficticio");
    expect(options.redirect).toBe("error");
  });
  it("webhook de WABA divergente não grava nem enfileira", async () => {
    const result = await new WhatsAppService().acceptWebhook(Buffer.from(JSON.stringify({ object: "whatsapp_business_account",
      entry: [{ id: "99999", changes: [{ field: "messages", value: payload }] }] })));
    expect(result).toEqual({ accepted: 0, ignored: 1 });
    expect(mocks.db.webhookEvent.createMany).not.toHaveBeenCalled(); expect(mocks.add).not.toHaveBeenCalled();
  });
  it("webhook já processado não gera outro job", async () => {
    mocks.db.webhookEvent.createMany.mockResolvedValue({ count: 0 });
    mocks.db.webhookEvent.findUniqueOrThrow.mockResolvedValue({ id: eventId, status: "PROCESSED" });
    const result = await new WhatsAppService().acceptWebhook(Buffer.from(JSON.stringify({ object: "whatsapp_business_account",
      entry: [{ id: waba, changes: [{ field: "messages", value: payload }] }] })));
    expect(result).toEqual({ accepted: 0, ignored: 1 }); expect(mocks.add).not.toHaveBeenCalled();
  });
  it("webhook válido grava a identidade WABA e job de tenant", async () => {
    const result = await new WhatsAppService().acceptWebhook(Buffer.from(JSON.stringify({ object: "whatsapp_business_account",
      entry: [{ id: waba, changes: [{ field: "messages", value: payload }] }] })));
    expect(result.accepted).toBe(1);
    expect(mocks.add).toHaveBeenCalledWith("message", { tenantId: a, webhookEventId: eventId }, { jobId: eventId });
    expect(mocks.db.webhookEvent.createMany).toHaveBeenCalledWith(expect.objectContaining({ data: [expect.objectContaining({ tenantId: a, payload: expect.objectContaining({ _atendeiaBusinessAccountId: waba }) as unknown })] }));
  });
});

describe("reservas duráveis e destino", () => {
  it("reenvio concorrente com mesmo requestId envia apenas uma mensagem", async () => {
    const service = new WhatsAppOutboundService();
    await Promise.all([service.send(human), service.send(human)]);
    expect(providerPosts()).toHaveLength(1); expect(messages.size).toBe(1); expect(conversation.status).toBe("WITH_HUMAN");
    expect(mocks.db.tenantSecret.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "secret-a", tenantId: a, type: "WHATSAPP_ACCESS_TOKEN" } }));
    const [url, init] = providerPosts()[0] as [URL, RequestInit];
    expect(url.pathname).toContain(`/${phone}/messages`);
    expect(JSON.parse(init.body as string)).toMatchObject({ to, text: { body: human.body } });
  });
  it("mesmo requestId com outro texto não dispara outra mensagem", async () => {
    const service = new WhatsAppOutboundService(); await service.send(human);
    await expect(service.send({ ...human, body: "Outro texto" })).rejects.toMatchObject({ code: "WHATSAPP_INTENT_CONFLICT" });
    expect(providerPosts()).toHaveLength(1);
  });
  it("timeout do provedor não autoriza reenvio automático", async () => {
    mocks.fetch.mockRejectedValue(new Error("simulated timeout"));
    const service = new WhatsAppOutboundService();
    const first = await service.send(human); const again = await service.send(human);
    expect(first?.status).toBe("QUEUED"); expect(again?.id).toBe(first?.id); expect(providerPosts()).toHaveLength(1);
  });
  it("reserva sobrevive a falha ao registrar resposta do provedor sem novo POST", async () => {
    mocks.db.message.update.mockRejectedValueOnce(new Error("simulated database failure after provider accepted"));
    const service = new WhatsAppOutboundService();
    await expect(service.send(human)).rejects.toThrow("simulated database failure");
    const again = await service.send(human);
    expect(again?.status).toBe("QUEUED"); expect(providerPosts()).toHaveLength(1);
  });
  it("usuário de outra empresa não envia para conversa cruzada", async () => {
    connections.push({ ...connection, tenantId: b, id: "conn-b", phoneNumberId: "100002" });
    await expect(new WhatsAppOutboundService().send({ ...human, tenantId: b })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(providerPosts()).toHaveLength(0); expect(messages.size).toBe(0);
  });
  it("agente sem atribuição permitida não envia", async () => {
    conversation.assignedMembershipId = "other-member";
    mocks.db.membership.findUnique.mockResolvedValue({ active: true, role: "AGENT", id: "member-a" });
    await expect(new WhatsAppOutboundService().send(human)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(providerPosts()).toHaveLength(0);
  });
  it("múltiplas conexões existentes falham fechadas", async () => {
    connections.push({ ...connection, id: "other", phoneNumberId: "100002" });
    await expect(new WhatsAppOutboundService().send(human)).rejects.toMatchObject({ code: "WHATSAPP_SCOPE_MISMATCH" });
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
  it("destinatário diferente do contato não recebe mensagem IA", async () => {
    event.status = "PROCESSING"; event.attempts = 1;
    expect(await new WhatsAppOutboundService().send({ ...ai, to: "5500000000002" })).toBeNull();
    expect(providerPosts()).toHaveLength(0);
  });
  it("atendente assumindo entre reserva e despacho bloqueia IA", async () => {
    event.status = "PROCESSING"; event.attempts = 1;
    mocks.db.conversation.findFirst.mockResolvedValueOnce({ ...conversation }).mockImplementationOnce(() => ({ ...conversation, status: "WITH_HUMAN", assignedMembershipId: "member-a" }));
    const result = await new WhatsAppOutboundService().send(ai);
    expect(result?.status).toBe("FAILED"); expect(providerPosts()).toHaveLength(0);
  });
  it("claim antigo não pode disparar IA", async () => {
    event.status = "PROCESSING"; event.attempts = 2;
    expect(await new WhatsAppOutboundService().send(ai)).toBeNull(); expect(providerPosts()).toHaveLength(0);
  });
  it("requestId obrigatório e separado por empresa e tipo", () => {
    expect(humanMessageSchema.safeParse({ body: "Olá" }).success).toBe(false);
    expect(humanMessageSchema.safeParse({ body: "Olá", requestId }).success).toBe(true);
    expect(outboundIntentId(a, "AI", eventId)).not.toBe(outboundIntentId(b, "AI", eventId));
    expect(outboundIntentId(a, "AI", eventId)).not.toBe(outboundIntentId(a, "HUMAN", eventId));
  });
});

describe("worker e retomada simulada", () => {
  it("processa evento uma vez e não duplica resposta no replay", async () => {
    await processWebhookJob(webhookJob, simulatedRedis);
    await processWebhookJob(webhookJob, simulatedRedis);
    expect(event.status).toBe("PROCESSED"); expect(messages.size).toBe(2);
    expect(providerPosts()).toHaveLength(1); expect(mocks.ai).toHaveBeenCalledTimes(1);
  });
  it("reivindica evento interrompido e impede reenvio de reserva já existente", async () => {
    event.status = "PROCESSING"; event.attempts = 2;
    messages.set("incoming", { id: "incoming", tenantId: a, conversationId: convId, body: "Olá?", direction: "INBOUND", sender: "CUSTOMER", status: "RECEIVED", externalMessageId: "wamid.test" });
    const intentId = outboundIntentId(a, "AI", eventId);
    messages.set(intentId, { id: intentId, tenantId: a, conversationId: convId, body: "Resposta", direction: "OUTBOUND", sender: "AI", status: "QUEUED" });
    await processWebhookJob(webhookJob, simulatedRedis);
    expect(event.attempts).toBe(3); expect(event.status).toBe("PROCESSED"); expect(conversation.status).toBe("WAITING_HUMAN");
    expect(mocks.ai).not.toHaveBeenCalled(); expect(providerPosts()).toHaveLength(0);
  });
  it("IA desativada transfere para atendente sem POST", async () => {
    mocks.ai.mockResolvedValue({ answer: "Transferência", confidence: 0, canAnswer: false, needsHuman: true, reason: "AI_DISABLED" });
    await processWebhookJob(webhookJob, simulatedRedis);
    expect(conversation.status).toBe("WAITING_HUMAN"); expect(providerPosts()).toHaveLength(0);
  });
  it("worker revalida conexão desativada antes de gravar mensagens", async () => {
    connections[0]!.status = "DISCONNECTED";
    await expect(processWebhookJob(webhookJob, simulatedRedis)).rejects.toThrow("Webhook processing failed");
    expect(event.status).toBe("FAILED"); expect(messages.size).toBe(0); expect(mocks.ai).not.toHaveBeenCalled();
  });
  it("evento legado sem WABA não dispara efeitos", async () => {
    event.payload = { metadata: payload.metadata, messages: payload.messages };
    await expect(processWebhookJob(webhookJob, simulatedRedis)).rejects.toThrow("Webhook processing failed");
    expect(messages.size).toBe(0); expect(mocks.fetch).not.toHaveBeenCalled();
  });
  it("job de tenant ou identidade divergente é rejeitado", async () => {
    await expect(processWebhookJob({ ...webhookJob, id: "invalid" }, simulatedRedis)).rejects.toThrow("identity");
    await processWebhookJob({ ...webhookJob, data: { tenantId: b, webhookEventId: eventId } }, simulatedRedis);
    expect(messages.size).toBe(0); expect(mocks.fetch).not.toHaveBeenCalled();
  });
  it("receipt atrasado não altera mensagem lida", async () => {
    event.eventType = "status.sent"; event.externalEventId = "status:wamid.outbound:sent:123";
    event.payload = { _atendeiaBusinessAccountId: waba, metadata: payload.metadata, statuses: [{ id: "wamid.outbound", status: "sent", timestamp: "123" }] };
    messages.set("already-read", { id: "already-read", tenantId: a, conversationId: convId, direction: "OUTBOUND", sender: "HUMAN", status: "READ", body: "Olá", externalMessageId: "wamid.outbound" });
    await processWebhookJob(webhookJob, simulatedRedis);
    expect(mocks.db.message.updateMany).not.toHaveBeenCalled(); expect(event.status).toBe("PROCESSED");
  });
  it("receipt de outra empresa não altera mensagem", async () => {
    event.eventType = "status.read"; event.externalEventId = "status:wamid.other:read:123";
    event.payload = { _atendeiaBusinessAccountId: waba, metadata: payload.metadata, statuses: [{ id: "wamid.other", status: "read", timestamp: "123" }] };
    messages.set("other", { id: "other", tenantId: b, conversationId: "other", direction: "OUTBOUND", sender: "HUMAN", status: "SENT", body: "Hi", externalMessageId: "wamid.other" });
    await processWebhookJob(webhookJob, simulatedRedis);
    expect(mocks.db.message.updateMany).not.toHaveBeenCalled(); expect(messages.get("other")?.status).toBe("SENT");
  });
  it.each([
    ["READ", "sent", "READ"], ["READ", "failed", "READ"], ["DELIVERED", "sent", "DELIVERED"],
    ["DELIVERED", "failed", "DELIVERED"], ["QUEUED", "sent", "SENT"], ["SENT", "failed", "FAILED"],
    ["FAILED", "delivered", "DELIVERED"], ["SENT", "read", "READ"], ["RECEIVED", "read", "RECEIVED"],
  ] as const)("preserva estado de entrega %s / %s → %s", (current, receipt, expected) => {
    expect(nextOutboundStatus(current, receipt)).toBe(expected);
  });
});

describe("WhatsApp V1.1 — BSUID", () => {
  const bsuid = "BR." + "Ab09".repeat(32);
  const other = "US.Bc91";
  const linked = { whatsappBsuid: bsuid, whatsappBsuidWabaId: waba };
  const only = { ...linked, whatsappUserId: null, phoneE164: null };
  const base = { metadata: payload.metadata, _atendeiaBusinessAccountId: waba };
  const text = { id: "wamid.test", type: "text", text: { body: "Pergunta" } };
  const job = () => processWebhookJob(webhookJob, simulatedRedis);
  const post = () => JSON.parse((providerPosts()[0] as [URL, RequestInit])[1].body as string) as Record<string, unknown>;

  function incoming(fields: Record<string, unknown>, profiles: unknown[] = [], siblings: unknown[] = []) {
    event.payload = { ...base, messages: [{ ...text, ...fields }, ...siblings], contacts: profiles };
  }

  function outgoing(status = "SENT") {
    messages.set("reply", { id: "reply", tenantId: a, conversationId: convId, direction: "OUTBOUND",
      sender: "HUMAN", status, body: "Teste", externalMessageId: "wamid.result" });
  }

  function notify(status: string, recipient: Record<string, unknown>, profiles?: unknown[]) {
    event.status = "RECEIVED";
    event.eventType = "status." + status;
    event.externalEventId = `status:wamid.result:${status}:123`;
    event.payload = { ...base, ...(profiles ? { contacts: profiles } : {}),
      statuses: [{ id: "wamid.result", status, timestamp: "123", ...recipient }] };
    return job();
  }

  it("recebe 131 caracteres pela API e pela fila simulada, sem telefone, e responde uma vez por recipient", async () => {
    contacts = [];
    const value = { metadata: payload.metadata, contacts: [{ user_id: bsuid, profile: { name: "Ana", username: "ignorar" } }],
      messages: [{ ...text, from_user_id: bsuid }] };
    const raw = Buffer.from(JSON.stringify({ object: "whatsapp_business_account",
      entry: [{ id: waba, changes: [{ field: "messages", value }] }] }));
    const signature = "sha256=" + createHmac("sha256", mocks.env.META_APP_SECRET).update(raw).digest("hex");
    const request = { body: raw, get: (field: string) => field === "x-hub-signature-256" ? signature : undefined } as unknown as Request;
    const response = { status: vi.fn().mockReturnThis(), json: vi.fn() };
    const controller = new WhatsAppController();
    await controller.receiveWebhook(request, response as unknown as ExpressResponse);
    expect(response.status).toHaveBeenCalledWith(200);
    expect(response.json).toHaveBeenCalledWith({ received: true, accepted: 1, ignored: 0 });
    mocks.db.conversation.findFirst.mockResolvedValueOnce(null);
    mocks.db.conversation.create.mockImplementation(() => ({ ...conversation }));
    expect(mocks.add).toHaveBeenCalledTimes(1);
    const [write] = mocks.db.webhookEvent.createMany.mock.calls[0] as [{ data: [{ payload: unknown }] }];
    event.payload = write.data[0].payload;
    await job();
    await job();
    expect(event.status).toBe("PROCESSED");
    expect(contacts).toHaveLength(1);
    expect(contacts[0]).toMatchObject({ ...only, tenantId: a, displayName: "Ana" });
    expect(mocks.db.conversation.create).toHaveBeenCalledExactlyOnceWith({ data: { tenantId: a, contactId: "contact-new" } });
    expect(messages.size).toBe(2);
    expect(mocks.publish).toHaveBeenCalledWith(simulatedRedis, a, { type: "conversation.updated", conversationId: convId });
    expect(providerPosts()).toHaveLength(1);
    expect(post()).toMatchObject({ recipient: bsuid, recipient_type: "individual" });
    expect(post()).not.toHaveProperty("to");
  });

  it("mantém o destino por telefone na V1 sem BSUID", async () => {
    incoming({ from: to }, [{ wa_id: to }]);
    await job();
    expect(post()).toHaveProperty("to", to);
    expect(post()).not.toHaveProperty("recipient");
  });

  it("aceita somente user_id do contato quando há uma única mensagem e um único contato", async () => {
    contacts = [];
    incoming({}, [{ user_id: bsuid }]);
    await job();
    expect(post()).toHaveProperty("recipient", bsuid);
  });

  it("identifica o perfil certo em lote sem misturar eventos ou usar a posição", async () => {
    contacts = [];
    incoming({ from_user_id: bsuid }, [{ user_id: other, profile: { name: "Outro" } },
      { user_id: bsuid, profile: { name: "Ana" } }], [{ id: "wamid.bad", type: "text", from: "bad" }]);
    await job();
    expect(contacts[0]).toMatchObject({ displayName: "Ana", ...only });
    expect(post()).toHaveProperty("recipient", bsuid);
  });

  it("telefone → par assinado → só BSUID mantém contato, conversa e telefone já conhecido", async () => {
    conversation.status = "WITH_HUMAN";
    incoming({ from: to });
    await job();
    for (const [index, data] of [{ from: to, from_user_id: bsuid }, { from_user_id: bsuid }].entries()) {
      const id = "wamid.next" + String(index);
      event.externalEventId = "message:" + id;
      event.status = "RECEIVED";
      incoming({ id, ...data });
      await job();
    }
    expect(contacts).toHaveLength(1);
    expect(contacts[0]).toMatchObject({ ...phoneContact, ...linked });
    expect(mocks.db.contact.create).not.toHaveBeenCalled();
    expect(mocks.db.conversation.create).not.toHaveBeenCalled();
    expect(messages.size).toBe(3);
    expect([...messages.values()].every(m => m.conversationId === convId)).toBe(true);
    expect(mocks.ai).not.toHaveBeenCalled();
    await new WhatsAppOutboundService().send(human);
    expect(post()).toHaveProperty("recipient", bsuid);
    expect(post()).not.toHaveProperty("to");
  });

  it("BSUID → telefone compartilhado pelo mesmo usuário mantém o vínculo", async () => {
    Object.assign(conversation.contact, only);
    incoming({ from: to, from_user_id: bsuid }, [{ user_id: bsuid, wa_id: to }]);
    await job();
    expect(contacts).toHaveLength(1);
    expect(contacts[0]).toMatchObject({ ...phoneContact, ...linked });
    expect(post()).toHaveProperty("recipient", bsuid);
  });

  it("não vincula vCard de terceiro ao remetente de uma mensagem de contatos", async () => {
    contacts = [];
    incoming({ type: "contacts", from_user_id: bsuid, contacts: [{ phones: [{ wa_id: to }] }] });
    await job();
    expect(contacts[0]).toMatchObject(only);
    expect(conversation.status).toBe("WAITING_HUMAN");
    expect(providerPosts()).toHaveLength(0);
  });

  it("isola o mesmo BSUID em duas empresas e não reutiliza o contato alheio", async () => {
    const theirs = { ...phoneContact, ...only, id: "contact-b", tenantId: b, displayName: "Outra empresa" };
    contacts = [theirs];
    incoming({ from_user_id: bsuid });
    await job();
    expect(contacts).toHaveLength(2);
    expect(contacts[0]).toEqual(theirs);
    expect(contacts[1]).toMatchObject({ ...only, tenantId: a });
    expect(mocks.db.contact.update).not.toHaveBeenCalled();
  });

  it.each([
    ["nenhum ID", {}, []],
    ["BSUID de 132 caracteres", { from_user_id: bsuid + "a" }, []],
    ["prefixo ausente", { from_user_id: "12345" }, []],
    ["username", { from_user_id: "@ana" }, []],
    ["espaço", { from_user_id: "BR.Ab9 " }, []],
    ["BSUID inválido mesmo com telefone", { from: to, from_user_id: "US." }, []],
    ["grupo", { from_user_id: bsuid, group_id: "group" }, []],
    ["somente parent", { from_parent_user_id: "BR.ENT.ABC" }, [{ parent_user_id: "BR.ENT.ABC" }]],
    ["IDs divergentes", { from_user_id: bsuid }, [{ user_id: other }]],
    ["BSUID divergente apesar de número coincidente", { from: to, from_user_id: bsuid }, [{ user_id: other, wa_id: to }]],
    ["dois perfis possíveis", { from_user_id: bsuid }, [{ user_id: bsuid }, { user_id: bsuid }]],
    ["par sem chave comum", { from: to }, [{ user_id: bsuid }]],
  ] as const)("bloqueia %s antes de gravar ou responder", async (_label, fields, profiles) => {
    incoming(fields, [...profiles]);
    await expect(job()).rejects.toThrow("Webhook processing failed");
    expect(event.status).toBe("FAILED");
    expect(messages.size).toBe(0);
    expect(mocks.db.contact.create).not.toHaveBeenCalled();
    expect(mocks.db.contact.update).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("não atribui um contato a várias mensagens sem remetente", async () => {
    incoming({}, [{ user_id: bsuid }], [{ id: "wamid.another", from_user_id: bsuid, type: "text" }]);
    await expect(job()).rejects.toThrow("Webhook processing failed");
    expect(messages.size).toBe(0);
  });

  it("não mescla dois contatos já distintos nem move o histórico", async () => {
    contacts.push({ ...phoneContact, id: "distinct", ...only });
    incoming({ from: to, from_user_id: bsuid });
    await expect(job()).rejects.toThrow("Webhook processing failed");
    expect(mocks.db.contact.update).not.toHaveBeenCalled();
    expect(messages.size).toBe(0);
  });

  it("não sobrescreve um BSUID diferente no mesmo telefone", async () => {
    Object.assign(conversation.contact, linked);
    incoming({ from: to, from_user_id: other });
    await expect(job()).rejects.toThrow("Webhook processing failed");
    expect(contacts[0]?.whatsappBsuid).toBe(bsuid);
    expect(providerPosts()).toHaveLength(0);
  });

  it("não reutiliza BSUID de WABA divergente na entrada nem no envio humano", async () => {
    Object.assign(conversation.contact, { ...linked, whatsappBsuidWabaId: "99999" });
    incoming({ from_user_id: bsuid });
    await expect(job()).rejects.toThrow("Webhook processing failed");
    await expect(new WhatsAppOutboundService().send(human)).rejects.toMatchObject({ code: "WHATSAPP_IDENTITY_CONFLICT" });
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("protege contra remapeamento na janela entre reserva e despacho humano", async () => {
    Object.assign(conversation.contact, only);
    mocks.db.conversation.findFirst.mockResolvedValueOnce({ ...conversation })
      .mockResolvedValueOnce({ ...conversation, status: "WITH_HUMAN", contact: { ...conversation.contact, whatsappBsuid: other } });
    expect((await new WhatsAppOutboundService().send(human))?.status).toBe("FAILED");
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("a IA não pode apontar para BSUID diferente", async () => {
    Object.assign(conversation.contact, only);
    event.status = "PROCESSING"; event.attempts = 1;
    expect(await new WhatsAppOutboundService().send({ ...ai, to: other })).toBeNull();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("retomada de entrada sem telefone preserva a reserva de IA", async () => {
    Object.assign(conversation.contact, only);
    incoming({ from_user_id: bsuid });
    await job();
    event.status = "PROCESSING";
    await job();
    expect(providerPosts()).toHaveLength(1);
    expect(messages.size).toBe(2);
    expect(mocks.ai).toHaveBeenCalledTimes(1);
  });

  it("timeout em resposta humana sem telefone não recorre ao número nem reenvia", async () => {
    Object.assign(conversation.contact, linked);
    mocks.fetch.mockRejectedValue(new Error("timeout"));
    const service = new WhatsAppOutboundService();
    expect((await service.send(human))?.status).toBe("QUEUED");
    await service.send(human);
    expect(providerPosts()).toHaveLength(1);
    expect(post()).not.toHaveProperty("to");
  });

  it("entrega e leitura só com BSUID, sem regredir por falha ou duplicação", async () => {
    Object.assign(conversation.contact, only);
    outgoing();
    await notify("delivered", { recipient_user_id: bsuid }, [{ user_id: bsuid }]);
    expect(messages.get("reply")?.status).toBe("DELIVERED");
    await notify("read", { recipient_user_id: bsuid }, [{ user_id: bsuid }]);
    await notify("read", { recipient_user_id: bsuid }, [{ user_id: bsuid }]);
    await notify("failed", { recipient_user_id: bsuid });
    expect(messages.get("reply")?.status).toBe("READ");
    expect(mocks.db.message.updateMany).toHaveBeenCalledTimes(2);
  });

  it("vincula primeiro par em recibo com número coincidente", async () => {
    outgoing();
    await notify("delivered", { recipient_id: to, recipient_user_id: bsuid }, [{ wa_id: to, user_id: bsuid }]);
    expect(contacts[0]).toMatchObject(linked);
    expect(messages.get("reply")?.status).toBe("DELIVERED");
  });

  it("falha de envio por telefone aceita ausência de contacts e de BSUID", async () => {
    outgoing();
    await notify("failed", { recipient_id: to });
    expect(messages.get("reply")?.status).toBe("FAILED");
  });

  it("recibo de falha por BSUID dispensa contacts e telefone", async () => {
    Object.assign(conversation.contact, only);
    outgoing();
    await notify("failed", { recipient_user_id: bsuid });
    expect(messages.get("reply")?.status).toBe("FAILED");
  });

  it("recibo com BSUID divergente não altera a entrega", async () => {
    Object.assign(conversation.contact, only);
    outgoing();
    await expect(notify("read", { recipient_user_id: other })).rejects.toThrow("Webhook processing failed");
    expect(messages.get("reply")?.status).toBe("SENT");
    expect(mocks.db.contact.update).not.toHaveBeenCalled();
  });

  it.each(["user_changed_number", "user_changed_user_id"])("suspende destino anterior em %s sem transferir histórico ou responder", async type => {
    Object.assign(conversation.contact, linked);
    incoming({ type: "system", system: { type, previous_user_id: bsuid, user_id: other } });
    await job();
    expect(contacts[0]).toMatchObject({ ...linked, whatsappIdentityReview: true });
    expect(mocks.ai).not.toHaveBeenCalled();
    expect(messages.size).toBe(0);
    await expect(new WhatsAppOutboundService().send(human)).rejects.toMatchObject({ code: "WHATSAPP_IDENTITY_REVIEW" });
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("CRM não permite redirecionar o contato sincronizado", async () => {
    mocks.db.contact.findFirst.mockResolvedValue({ source: "WHATSAPP", ...only });
    await expect(new CrmService().update(ctx, "contact-a", { phoneE164: "+5511111111111" }))
      .rejects.toMatchObject({ code: "SYNCED_PHONE" });
    expect(mocks.db.contact.updateMany).not.toHaveBeenCalled();
  });

  it("não interpreta wa_id isolado como número de telefone", async () => {
    contacts = [];
    incoming({ from_user_id: bsuid }, [{ user_id: bsuid, wa_id: "99123456" }]);
    await job();
    expect(contacts[0]).toMatchObject(only);
    expect(post()).toHaveProperty("recipient", bsuid);
  });

  it("prioriza o número explícito de from quando wa_id é diferente e o BSUID confere", async () => {
    incoming({ from: to, from_user_id: bsuid }, [{ user_id: bsuid, wa_id: "99123456" }]);
    await job();
    expect(contacts[0]).toMatchObject({ ...phoneContact, ...linked });
    expect(post()).not.toHaveProperty("to");
  });

  it("não troca o telefone de um BSUID conhecido sem evento de mudança", async () => {
    Object.assign(conversation.contact, linked);
    incoming({ from: "99123456", from_user_id: bsuid });
    await expect(job()).rejects.toThrow("Webhook processing failed");
    expect(conversation.contact.whatsappUserId).toBe(to);
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("aviso de troca com BSUID anterior ainda desconhecido suspende o contato legado pelo número", async () => {
    incoming({ from: to, type: "system", system: { type: "user_changed_number", previous_user_id: bsuid, user_id: other, wa_id: "99123456" } });
    await job();
    expect(conversation.contact.whatsappIdentityReview).toBe(true);
    await expect(new WhatsAppOutboundService().send(human)).rejects.toMatchObject({ code: "WHATSAPP_IDENTITY_REVIEW" });
    expect(messages.size).toBe(0);
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("não reatribui número já vinculado a outro BSUID por aviso atrasado", async () => {
    Object.assign(conversation.contact, linked);
    incoming({ from: to, type: "system", system: { type: "user_changed_number", previous_user_id: other, user_id: "US.C4", wa_id: "99123456" } });
    await job();
    expect(conversation.contact).toMatchObject({ ...phoneContact, ...linked });
    expect(mocks.db.auditLog.create).toHaveBeenCalledTimes(1);
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("não aprende novos identificadores a partir de um recibo de falha", async () => {
    outgoing();
    await notify("failed", { recipient_id: to, recipient_user_id: bsuid });
    expect(conversation.contact.whatsappBsuid).toBeNull();
    expect(messages.get("reply")?.status).toBe("FAILED");
  });

  it("recibo de grupo não altera conversa individual", async () => {
    outgoing();
    await expect(notify("read", { recipient_type: "group", recipient_id: to })).rejects.toThrow("Webhook processing failed");
    expect(messages.get("reply")?.status).toBe("SENT");
  });

  it("bloqueia perfil que tenta ligar o telefone de outro contato por recibo", async () => {
    contacts.push({ ...phoneContact, id: "other-user", ...only });
    outgoing();
    await expect(notify("delivered", { recipient_user_id: bsuid, recipient_id: to })).rejects.toThrow("Webhook processing failed");
    expect(mocks.db.contact.update).not.toHaveBeenCalled();
    expect(messages.get("reply")?.status).toBe("SENT");
  });

  it("alteração de BSUID após a assinatura não entra na fila", async () => {
    const raw = Buffer.from(JSON.stringify({ object: "whatsapp_business_account", entry: [
      { id: waba, changes: [{ field: "messages", value: { metadata: payload.metadata, messages: [{ ...text, from_user_id: bsuid }] } }] },
    ] }));
    const signature = "sha256=" + createHmac("sha256", mocks.env.META_APP_SECRET).update(raw).digest("hex");
    const request = { body: Buffer.from(raw.toString().replace(bsuid, other)), get: () => signature } as unknown as Request;
    await expect(new WhatsAppController().receiveWebhook(request, {} as ExpressResponse)).rejects.toMatchObject({ statusCode: 403 });
    expect(mocks.db.webhookEvent.createMany).not.toHaveBeenCalled();
    expect(mocks.add).not.toHaveBeenCalled();
  });

  it("a segunda empresa usa o mesmo BSUID apenas com a própria conexão e segredo", async () => {
    const otherWaba = "200002";
    connections.push({ ...connection, tenantId: b, id: "conn-b", phoneNumberId: "100002", businessAccountId: otherWaba, accessTokenSecretId: "secret-b" });
    Object.assign(conversation.contact, only);
    await new WhatsAppOutboundService().send(human);
    const otherContact = { ...phoneContact, ...only, id: "contact-b", tenantId: b, whatsappBsuidWabaId: otherWaba };
    const second = { ...conversation, id: "conv-b", contact: otherContact, assignedMembershipId: null };
    mocks.db.conversation.findFirst.mockResolvedValue(second);
    mocks.db.tenantSecret.findFirst.mockResolvedValue({ ciphertext: encryptSecret("synthetic-b") });
    await new WhatsAppOutboundService().send({ ...human, tenantId: b, conversationId: second.id });
    const calls = providerPosts() as [URL, RequestInit][];
    expect(calls).toHaveLength(2);
    expect(calls.map(([url]) => url.pathname)).toEqual(["/v26.0/100001/messages", "/v26.0/100002/messages"]);
    expect(calls.map(([, init]) => new Headers(init.headers).get("authorization"))).toEqual(["Bearer " + token, "Bearer synthetic-b"]);
    for (const [, init] of calls) {
      expect(JSON.parse(init.body as string)).toHaveProperty("recipient", bsuid);
      expect(JSON.parse(init.body as string)).not.toHaveProperty("to");
    }
    expect(mocks.db.tenantSecret.findFirst).toHaveBeenLastCalledWith(expect.objectContaining({
      where: { id: "secret-b", tenantId: b, type: "WHATSAPP_ACCESS_TOKEN" },
    }));
  });

  it("não grava alteração de telefone se o vínculo passar de manual para sincronizado durante a edição", async () => {
    mocks.db.contact.findFirst.mockResolvedValue({ source: "MANUAL", whatsappBsuid: null, whatsappIdentityReview: false });
    mocks.db.contact.updateMany.mockResolvedValue({ count: 0 });
    await expect(new CrmService().update(ctx, "contact-a", { phoneE164: "+5511111111111" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(mocks.db.contact.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "contact-a", tenantId: a, source: "MANUAL", whatsappBsuid: null, whatsappIdentityReview: false },
    }));
  });

  it("rejeita destino inválido no próprio cliente antes de fazer a requisição", async () => {
    await expect(new MetaWhatsAppClient().sendText({ phoneNumberId: phone, accessToken: token, to: "BR.A_B", body: "Teste" }))
      .rejects.toMatchObject({ code: "WHATSAPP_IDENTITY_CONFLICT" });
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
});
