import { Worker, type Job } from "bullmq";
import { Redis } from "ioredis";
import { z } from "zod";
import { logger } from "../config/logger.js";
import { prisma } from "../infra/database/prisma.js";
import type { Prisma } from "../generated/prisma/client.js";
import { publishTenantEvent } from "../infra/realtime/pubsub.js";
import { requireRedisUrl } from "../infra/redis/redis.js";
import { AiService } from "../modules/ai/ai.service.js";
import { shouldRunAiForConversation } from "../modules/conversations/conversation-policy.js";
import { WhatsAppOutboundService } from "../modules/whatsapp/outbound.service.js";
import { assertWhatsAppEnabled, outboundIntentId, requireSingleConnection, withWhatsAppTenantLock } from "../modules/whatsapp/whatsapp-scope.js";
import { nextOutboundStatus } from "../modules/whatsapp/delivery-status.js";

const jobSchema = z.object({ tenantId: z.uuid(), webhookEventId: z.uuid() });
const webhookValueSchema = z.object({
  _atendeiaBusinessAccountId: z.string().min(1),
  metadata: z.object({ phone_number_id: z.string().min(1) }),
  contacts: z.array(z.object({ wa_id: z.string(), profile: z.object({ name: z.string().optional() }).optional() }).passthrough()).optional(),
  messages: z.array(z.object({
    id: z.string().min(1), from: z.string().regex(/^\d{5,15}$/u), type: z.string(),
    text: z.object({ body: z.string() }).optional(),
  }).passthrough()).optional(),
  statuses: z.array(z.object({
    id: z.string().min(1), status: z.string(), timestamp: z.string().optional(),
  }).passthrough()).optional(),
}).passthrough();
type Payload = z.infer<typeof webhookValueSchema>;
type Claim = { tenantId: string; webhookEventId: string; attempt: number };

const aiService = new AiService();
const outboundService = new WhatsAppOutboundService();

export function createWhatsAppWebhookWorker() {
  assertWhatsAppEnabled();
  const redisUrl = requireRedisUrl();
  const connection = new Redis(redisUrl, { maxRetriesPerRequest: null });
  const realtimePublisher = new Redis(redisUrl, { maxRetriesPerRequest: 1 });
  const worker = new Worker("whatsapp-webhooks", async (job) => processWebhookJob(job, realtimePublisher), { connection, concurrency: 10 });
  worker.on("completed", (job) => logger.debug({ jobId: job.id }, "Webhook job completed"));
  // No raw provider error, payload, token or phone in routine worker logs.
  worker.on("failed", (job) => logger.error({ jobId: job?.id }, "Webhook job failed"));
  worker.on("error", () => logger.error("Webhook worker error"));
  return { worker, connection, realtimePublisher };
}

async function hasClaim(tx: Prisma.TransactionClient, claim: Claim) {
  return Boolean(await tx.webhookEvent.findFirst({
    where: { id: claim.webhookEventId, tenantId: claim.tenantId, status: "PROCESSING", attempts: claim.attempt },
    select: { id: true },
  }));
}

export async function processWebhookJob(job: Pick<Job, "data" | "id">, realtimePublisher: Redis): Promise<void> {
  assertWhatsAppEnabled();
  const input = jobSchema.parse(job.data);
  if (job.id !== input.webhookEventId) throw new Error("Webhook job identity mismatch");

  // BullMQ's job lock is not itself a database fencing token. A stalled job
  // can be reclaimed; attempts fences all later effects from old workers.
  const claimed = await withWhatsAppTenantLock(input.tenantId, async (tx) => {
    const event = await tx.webhookEvent.findFirst({ where: { id: input.webhookEventId, tenantId: input.tenantId } });
    if (!event || event.status === "PROCESSED" || event.status === "IGNORED") return null;
    const updated = await tx.webhookEvent.update({
      where: { id: event.id, tenantId: input.tenantId },
      data: { status: "PROCESSING", attempts: { increment: 1 } },
    });
    return updated;
  });
  if (!claimed) return;
  const claim = { ...input, attempt: claimed.attempts };
  try {
    // Old events without independently captured WABA identity fail closed.
    const payload = webhookValueSchema.parse(claimed.payload);
    if (claimed.eventType === "message") {
      await processInboundMessage(claim, claimed.externalEventId, payload, realtimePublisher);
    } else if (claimed.eventType.startsWith("status.")) {
      await processStatus(claim, claimed.externalEventId, payload);
    }
    await prisma.webhookEvent.updateMany({
      where: { id: claim.webhookEventId, tenantId: claim.tenantId, status: "PROCESSING", attempts: claim.attempt },
      data: { status: "PROCESSED", processedAt: new Date() },
    });
  } catch {
    await prisma.webhookEvent.updateMany({
      where: { id: claim.webhookEventId, tenantId: claim.tenantId, status: "PROCESSING", attempts: claim.attempt },
      data: { status: "FAILED" },
    });
    throw new Error("Webhook processing failed");
  }
}

async function processInboundMessage(claim: Claim, externalEventId: string, payload: Payload, realtimePublisher: Redis) {
  const { tenantId } = claim;
  const message = payload.messages?.find(item => externalEventId === `message:${item.id}`);
  if (!message) throw new Error("Webhook message identity mismatch");
  const body = message.type === "text" ? message.text?.body?.trim() : undefined;

  const saved = await withWhatsAppTenantLock(tenantId, async (tx) => {
    if (!await hasClaim(tx, claim)) return null;
    await requireSingleConnection(tx, tenantId, payload.metadata.phone_number_id, payload._atendeiaBusinessAccountId);
    const prior = await tx.message.findUnique({
      where: { tenantId_externalMessageId: { tenantId, externalMessageId: message.id } },
      select: { conversationId: true, direction: true, conversation: { select: { contact: { select: { whatsappUserId: true } } } } },
    });
    if (prior) {
      if (prior.direction !== "INBOUND" || prior.conversation.contact.whatsappUserId !== message.from) throw new Error("Webhook message identity mismatch");
      return tx.conversation.findFirstOrThrow({ where: { id: prior.conversationId, tenantId } });
    }
    const contactProfile = payload.contacts?.find(contact => contact.wa_id === message.from);
    const receivedAt = new Date();
    const contact = await tx.contact.upsert({
      where: { tenantId_whatsappUserId: { tenantId, whatsappUserId: message.from } },
      create: { tenantId, whatsappUserId: message.from, phoneE164: `+${message.from}`,
        displayName: contactProfile?.profile?.name ?? null, source: "WHATSAPP", lastInteractionAt: receivedAt },
      update: { phoneE164: `+${message.from}`, source: "WHATSAPP", lastInteractionAt: receivedAt, archivedAt: null,
        ...(contactProfile?.profile?.name ? { displayName: contactProfile.profile.name } : {}) },
    });
    let conversation = await tx.conversation.findFirst({
      where: { tenantId, contactId: contact.id, status: { in: ["OPEN", "WAITING_HUMAN", "WITH_HUMAN"] } },
      orderBy: { updatedAt: "desc" },
    });
    conversation ??= await tx.conversation.create({ data: { tenantId, contactId: contact.id } });
    await tx.message.create({ data: {
      tenantId, conversationId: conversation.id, externalMessageId: message.id,
      direction: "INBOUND", sender: "CUSTOMER", status: "RECEIVED", body: body || `[Mensagem ${message.type} recebida]`,
    } });
    return conversation;
  });
  if (!saved) return;
  const notify = () => publishTenantEvent(realtimePublisher, tenantId, { type: "conversation.updated", conversationId: saved.id });
  if (!shouldRunAiForConversation(saved)) { await notify(); return; }

  // Replayed inbound messages never trigger a second outbound reservation.
  const existingIntent = await prisma.message.findFirst({
    where: { id: outboundIntentId(tenantId, "AI", claim.webhookEventId), tenantId },
    select: { conversationId: true, sender: true, status: true },
  });
  if (existingIntent) {
    if (existingIntent.conversationId !== saved.id || existingIntent.sender !== "AI") throw new Error("Outbound identity mismatch");
    if (existingIntent.status === "QUEUED" || existingIntent.status === "FAILED") {
      await markWaitingForHuman(claim, saved.id, "WHATSAPP_DELIVERY_UNCERTAIN");
    }
    await notify();
    return;
  }
  if (!body) {
    await markWaitingForHuman(claim, saved.id, "UNSUPPORTED_MESSAGE_TYPE");
    await notify();
    return;
  }

  const history = await prisma.message.findMany({
    where: { tenantId, conversationId: saved.id },
    select: { sender: true, body: true }, orderBy: { createdAt: "desc" }, take: 20,
  });
  const answer = await aiService.answer({ tenantId, question: body, history: history.reverse() });
  if (["AI_DISABLED", "AI_PROVIDER_NOT_CONFIGURED", "EXTERNAL_INTEGRATIONS_DISABLED"].includes(answer.reason)) {
    await markWaitingForHuman(claim, saved.id, answer.reason);
  } else {
    const result = await outboundService.send({
      tenantId, conversationId: saved.id, phoneNumberId: payload.metadata.phone_number_id,
      businessAccountId: payload._atendeiaBusinessAccountId, to: message.from, body: answer.answer,
      sender: "AI", webhookEventId: claim.webhookEventId, attempt: claim.attempt, ai: answer,
    });
    if (result?.status === "QUEUED" || result?.status === "FAILED") {
      await markWaitingForHuman(claim, saved.id, "WHATSAPP_DELIVERY_UNCERTAIN");
    }
  }
  await notify();
}

async function markWaitingForHuman(claim: Claim, conversationId: string, reason: string): Promise<void> {
  await withWhatsAppTenantLock(claim.tenantId, async (tx) => {
    if (!await hasClaim(tx, claim)) return;
    const changed = await tx.conversation.updateMany({
      where: { id: conversationId, tenantId: claim.tenantId, status: "OPEN", assignedMembershipId: null },
      data: { status: "WAITING_HUMAN", needsHumanReason: reason },
    });
    if (changed.count === 1) await tx.auditLog.create({
      data: { tenantId: claim.tenantId, action: "conversation.transferred_to_human", resourceType: "conversation",
        resourceId: conversationId, metadata: { reason, source: "AI" } },
    });
  });
}

async function processStatus(claim: Claim, externalEventId: string, payload: Payload) {
  const status = payload.statuses?.find(item => externalEventId === `status:${item.id}:${item.status}:${item.timestamp ?? "unknown"}`);
  if (!status) throw new Error("Webhook status identity mismatch");
  await withWhatsAppTenantLock(claim.tenantId, async (tx) => {
    if (!await hasClaim(tx, claim)) return;
    await requireSingleConnection(tx, claim.tenantId, payload.metadata.phone_number_id, payload._atendeiaBusinessAccountId);
    const message = await tx.message.findUnique({
      where: { tenantId_externalMessageId: { tenantId: claim.tenantId, externalMessageId: status.id } },
      select: { id: true, status: true, direction: true },
    });
    if (!message || message.direction !== "OUTBOUND") return;
    const next = nextOutboundStatus(message.status, status.status);
    if (next !== message.status) await tx.message.updateMany({
      where: { id: message.id, tenantId: claim.tenantId, direction: "OUTBOUND", status: message.status },
      data: { status: next },
    });
  });
}
