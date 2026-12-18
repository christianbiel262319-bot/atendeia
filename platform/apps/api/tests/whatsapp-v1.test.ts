import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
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
    contact: { upsert: vi.fn() },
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
type Conversation = { id: string; status: string; assignedMembershipId: string | null; contact: { whatsappUserId: string } };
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
  conversation = { id: convId, status: "OPEN", assignedMembershipId: null, contact: { whatsappUserId: to } };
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
  mocks.db.contact.upsert.mockResolvedValue({ id: "contact-a" });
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
    const msg = { ...data, id: data.id ?? "inbound" }; if (messages.has(msg.id)) throw Error("duplicate");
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
