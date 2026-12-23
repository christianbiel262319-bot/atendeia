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
import { addressSelect, checkIdentity, destination, inboundMessage, readIdentity, receipt } from "../modules/whatsapp/whatsapp-identity.js";
import { confirmReceiptIdentity, reviewIdentityChange, syncContact } from "../modules/whatsapp/whatsapp-contact.js";

const jobSchema = z.object({ tenantId: z.uuid(), webhookEventId: z.uuid() });
const webhookValueSchema = z.object({
  _atendeiaBusinessAccountId: z.string().min(1),
  metadata: z.object({ phone_number_id: z.string().min(1) }),
  // Only parse the selected event. A malformed sibling must not poison the batch.
  contacts: z.array(z.unknown()).default([]),
  messages: z.array(z.object({ id: z.string().min(1) }).passthrough()).optional(),
  statuses: z.array(z.object({
    id: z.string().min(1), status: z.string(), timestamp: z.string().optional(),
  }).passthrough()).optional(),
}).passthrough();
type Payload = z.infer<typeof webhookValueSchema>;
function singleEvent(payload: Payload) {
  return (payload.messages?.length ?? 0) + (payload.statuses?.length ?? 0) === 1;
}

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
  const matches = payload.messages?.filter(item => externalEventId === `message:${item.id}`);
  if (matches?.length !== 1) throw new Error("Webhook message identity mismatch");
  const message = inboundMessage.parse(matches[0]);
  const waba = payload._atendeiaBusinessAccountId;
  if (message.type === "system") {
    await withWhatsAppTenantLock(tenantId, async tx => {
      if (!await hasClaim(tx, claim)) return;
      await requireSingleConnection(tx, tenantId, payload.metadata.phone_number_id, waba);
      await reviewIdentityChange(tx, tenantId, waba, claim.webhookEventId, message);
    });
    return;
  }
  const identity = readIdentity(message.from, message.from_user_id, payload.contacts, singleEvent(payload));
  const body = message.type === "text" ? message.text?.body?.trim() : undefined;

  const inbound = await withWhatsAppTenantLock(tenantId, async (tx) => {
    if (!await hasClaim(tx, claim)) return null;
    await requireSingleConnection(tx, tenantId, payload.metadata.phone_number_id, payload._atendeiaBusinessAccountId);
    const prior = await tx.message.findUnique({
      where: { tenantId_externalMessageId: { tenantId, externalMessageId: message.id } },
      select: { conversationId: true, direction: true, conversation: { select: { contact: { select: addressSelect } } } },
    });
    if (prior) {
      if (prior.direction !== "INBOUND") throw new Error("Webhook message identity mismatch");
      const target = checkIdentity(prior.conversation.contact, identity, waba);
      const conversation = await tx.conversation.findFirstOrThrow({ where: { id: prior.conversationId, tenantId } });
      return { conversation, target };
    }
    const contact = await syncContact(tx, tenantId, waba, identity);
    const target = destination(contact, waba);
    let conversation = await tx.conversation.findFirst({
      where: { tenantId, contactId: contact.id, status: { in: ["OPEN", "WAITING_HUMAN", "WITH_HUMAN"] } },
      orderBy: { updatedAt: "desc" },
    });
    conversation ??= await tx.conversation.create({ data: { tenantId, contactId: contact.id } });
    await tx.message.create({ data: {
      tenantId, conversationId: conversation.id, externalMessageId: message.id,
      direction: "INBOUND", sender: "CUSTOMER", status: "RECEIVED", body: body || `[Mensagem ${message.type} recebida]`,
    } });
    return { conversation, target };
  });
  if (!inbound) return;
  const { conversation: saved, target } = inbound;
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
      businessAccountId: waba, to: target, body: answer.answer,
      sender: "AI", webhookEventId: claim.webhookEventId, attempt: claim.attempt, ai: answer,
    });
    if (!result) {
      await markWaitingForHuman(claim, saved.id, "WHATSAPP_DESTINATION_RECHECK");
    } else if (result.status === "QUEUED" || result.status === "FAILED") {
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
  const statuses = payload.statuses?.filter(item => externalEventId === `status:${item.id}:${item.status}:${item.timestamp ?? "unknown"}`);
  const status = statuses?.[0];
  if (!status || statuses.length !== 1) throw new Error("Webhook status identity mismatch");
  await withWhatsAppTenantLock(claim.tenantId, async (tx) => {
    if (!await hasClaim(tx, claim)) return;
    await requireSingleConnection(tx, claim.tenantId, payload.metadata.phone_number_id, payload._atendeiaBusinessAccountId);
    const message = await tx.message.findUnique({
      where: { tenantId_externalMessageId: { tenantId: claim.tenantId, externalMessageId: status.id } },
      select: { id: true, status: true, direction: true,
        conversation: { select: { contact: { select: { id: true, ...addressSelect } } } } },
    });
    if (!message || message.direction !== "OUTBOUND") return;
    const recipient = receipt.parse(status);
    // Legacy receipts may carry only the scoped external message ID.
    if (recipient.recipient_id || recipient.recipient_user_id || payload.contacts.length) {
      const identity = readIdentity(recipient.recipient_id, recipient.recipient_user_id, payload.contacts, singleEvent(payload));
      await confirmReceiptIdentity(tx, claim.tenantId, payload._atendeiaBusinessAccountId, message.conversation.contact, identity, status.status);
    }
    const next = nextOutboundStatus(message.status, status.status);
    if (next !== message.status) await tx.message.updateMany({
      where: { id: message.id, tenantId: claim.tenantId, direction: "OUTBOUND", status: message.status },
      data: { status: next },
    });
  });
}
