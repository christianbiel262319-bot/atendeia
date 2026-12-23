import { AppError, forbidden } from "../../core/errors/app-error.js";
import { decryptSecret, sha256 } from "../../core/security/crypto.js";
import type { Prisma } from "../../generated/prisma/client.js";
import { shouldRunAiForConversation } from "../conversations/conversation-policy.js";
import { addressSelect, destination } from "./whatsapp-identity.js";
import { MetaWhatsAppClient } from "./meta.client.js";
import { assertWhatsAppEnabled, outboundIntentId, requireSingleConnection, withWhatsAppTenantLock } from "./whatsapp-scope.js";

const metaClient = new MetaWhatsAppClient();
type BaseIntent = { tenantId: string; conversationId: string; body: string };
type HumanIntent = BaseIntent & { sender: "HUMAN"; userId: string; requestId: string };
type AiIntent = BaseIntent & {
  sender: "AI"; webhookEventId: string; attempt: number;
  phoneNumberId: string; businessAccountId: string; to: string;
  ai: { confidence: number; canAnswer: boolean; needsHuman: boolean; reason: string };
};
type Intent = HumanIntent | AiIntent;

async function currentScope(tx: Prisma.TransactionClient, input: Intent, bound?: { phoneNumberId: string; businessAccountId: string }) {
  const connection = await requireSingleConnection(tx, input.tenantId,
    input.sender === "AI" ? input.phoneNumberId : bound?.phoneNumberId,
    input.sender === "AI" ? input.businessAccountId : bound?.businessAccountId);
  const conversation = await tx.conversation.findFirst({
    where: { id: input.conversationId, tenantId: input.tenantId },
    select: { id: true, assignedMembershipId: true, status: true, contact: { select: addressSelect } },
  });
  if (!conversation) throw new AppError(404, "NOT_FOUND", "Conversa não encontrada");
  if (input.sender === "AI") {
    const claim = await tx.webhookEvent.findFirst({
      where: { id: input.webhookEventId, tenantId: input.tenantId, status: "PROCESSING", attempts: input.attempt, eventType: "message" },
      select: { id: true },
    });
    if (!claim || destination(conversation.contact, connection.businessAccountId) !== input.to ||
        !shouldRunAiForConversation(conversation)) return null;
    return { connection, conversation, membershipId: null };
  }
  const actor = await tx.membership.findUnique({
    where: { tenantId_userId: { tenantId: input.tenantId, userId: input.userId } },
    select: { id: true, role: true, active: true },
  });
  if (!actor?.active || actor.role === "VIEWER") throw forbidden();
  if (actor.role === "AGENT" && conversation.assignedMembershipId && conversation.assignedMembershipId !== actor.id) {
    throw forbidden("A conversa está atribuída a outra pessoa");
  }
  if (conversation.status === "RESOLVED" || conversation.status === "ARCHIVED") {
    throw new AppError(409, "CONVERSATION_CLOSED", "A conversa está encerrada");
  }
  return { connection, conversation, membershipId: conversation.assignedMembershipId ?? actor.id };
}

async function moveAiToHuman(tx: Prisma.TransactionClient, input: AiIntent, reason: string) {
  const changed = await tx.conversation.updateMany({
    where: { id: input.conversationId, tenantId: input.tenantId, status: "OPEN", assignedMembershipId: null },
    data: { status: "WAITING_HUMAN", needsHumanReason: reason },
  });
  if (changed.count === 1) await tx.auditLog.create({
    data: { tenantId: input.tenantId, action: "conversation.transferred_to_human",
      resourceType: "conversation", resourceId: input.conversationId, metadata: { reason, source: "AI" } },
  });
}

export class WhatsAppOutboundService {
  async send(input: Intent) {
    assertWhatsAppEnabled();
    const operationId = input.sender === "AI" ? input.webhookEventId : JSON.stringify([input.userId, input.requestId]);
    const id = outboundIntentId(input.tenantId, input.sender, operationId);
    const hash = sha256(JSON.stringify([input.conversationId, input.sender, operationId, input.sender === "HUMAN" ? input.body : input.to]));

    // Persist the reservation before any provider call. Only the invocation
    // that created it may send. A retry never reissues an ambiguous POST.
    const reservation = await withWhatsAppTenantLock(input.tenantId, async (tx) => {
      const scope = await currentScope(tx, input);
      const prior = await tx.message.findFirst({ where: { id, tenantId: input.tenantId } });
      if (prior) {
        if (prior.conversationId !== input.conversationId || prior.sender !== input.sender ||
            prior.direction !== "OUTBOUND" || prior.providerPayloadHash !== hash) {
          throw new AppError(409, "WHATSAPP_INTENT_CONFLICT", "Identidade da operação de envio divergente");
        }
        return { message: prior, created: false as const };
      }
      if (!scope) return null;
      const target = destination(scope.conversation.contact, scope.connection.businessAccountId);
      const message = await tx.message.create({
        data: {
          id, tenantId: input.tenantId, conversationId: input.conversationId, direction: "OUTBOUND",
          sender: input.sender, status: "QUEUED", body: input.body, providerPayloadHash: hash,
          ...(input.sender === "AI" ? {
            aiConfidence: input.ai.confidence, aiCanAnswer: input.ai.canAnswer,
            aiNeedsHuman: input.ai.needsHuman, aiReason: input.ai.reason,
          } : {}),
        },
      });
      if (input.sender === "HUMAN") {
        await tx.conversation.updateMany({
          where: { id: input.conversationId, tenantId: input.tenantId },
          data: { status: "WITH_HUMAN", assignedMembershipId: scope.membershipId },
        });
      }
      return { message, created: true as const, bound: {
        phoneNumberId: scope.connection.phoneNumberId, businessAccountId: scope.connection.businessAccountId,
        target,
      } };
    });
    if (!reservation || !reservation.created) return reservation?.message ?? null;

    // Serialize the final permission check and dispatch with human takeover,
    // resolve, reconnect and other sends. The reservation is already durable.
    return withWhatsAppTenantLock(input.tenantId, async (tx) => {
      const message = await tx.message.findFirstOrThrow({ where: { id, tenantId: input.tenantId } });
      if (message.status !== "QUEUED" || message.externalMessageId) return message;
      let scope: Awaited<ReturnType<typeof currentScope>>;
      try {
        assertWhatsAppEnabled();
        scope = await currentScope(tx, input, reservation.bound);
        if (scope && destination(scope.conversation.contact, scope.connection.businessAccountId) !== reservation.bound.target) scope = null;
        if (input.sender === "HUMAN" && scope?.conversation.status !== "WITH_HUMAN") scope = null;
      } catch {
        scope = null;
      }
      if (!scope) {
        return tx.message.update({ where: { id, tenantId: input.tenantId }, data: { status: "FAILED" } });
      }
      const secret = await tx.tenantSecret.findFirst({
        where: { id: scope.connection.accessTokenSecretId!, tenantId: input.tenantId, type: "WHATSAPP_ACCESS_TOKEN" },
        select: { ciphertext: true },
      });
      if (!secret) {
        if (input.sender === "AI") await moveAiToHuman(tx, input, "WHATSAPP_SECRET_UNAVAILABLE");
        return tx.message.update({ where: { id, tenantId: input.tenantId }, data: { status: "FAILED" } });
      }

      let accessToken: string;
      try {
        accessToken = decryptSecret(secret.ciphertext);
      } catch {
        if (input.sender === "AI") await moveAiToHuman(tx, input, "WHATSAPP_SECRET_UNAVAILABLE");
        return tx.message.update({ where: { id, tenantId: input.tenantId }, data: { status: "FAILED" } });
      }
      let externalMessageId: string | undefined;
      try {
        const sent = await metaClient.sendText({
          phoneNumberId: scope.connection.phoneNumberId,
          accessToken,
          to: reservation.bound.target,
          body: message.body,
        });
        const returnedId = Array.isArray(sent.messages) ? sent.messages[0]?.id : undefined;
        if (typeof returnedId === "string" && returnedId.length > 0 && returnedId.length <= 120) externalMessageId = returnedId;
      } catch {
        // A transport failure is not evidence that Meta did not receive the
        // request. Do not automatically retry. Keep the reservation for review.
      }
      if (externalMessageId) {
        const updated = await tx.message.update({
          where: { id, tenantId: input.tenantId },
          data: { status: "SENT", externalMessageId },
        });
        if (input.sender === "AI" && input.ai.needsHuman) await moveAiToHuman(tx, input, input.ai.reason);
        await tx.auditLog.create({
          data: { tenantId: input.tenantId, ...(input.sender === "HUMAN" ? { actorUserId: input.userId } : {}),
            action: "whatsapp.message_sent", resourceType: "message", resourceId: message.id },
        });
        return updated;
      }
      await tx.auditLog.create({
        data: { tenantId: input.tenantId, ...(input.sender === "HUMAN" ? { actorUserId: input.userId } : {}),
          action: "whatsapp.delivery_unconfirmed", resourceType: "message", resourceId: message.id },
      });
      if (input.sender === "AI") await moveAiToHuman(tx, input, "WHATSAPP_DELIVERY_UNCERTAIN");
      return message;
    });
  }
}
