import { AppError } from "../../core/errors/app-error.js";
import type { TenantContext } from "../../core/tenant/tenant-context.js";
import { prisma } from "../../infra/database/prisma.js";
import { WhatsAppOutboundService } from "../whatsapp/outbound.service.js";

import { withWhatsAppTenantLock } from "../whatsapp/whatsapp-scope.js";

const outboundService = new WhatsAppOutboundService();

export class ConversationService {
  async list(
    context: TenantContext,
    input: {
      status?: "OPEN" | "WAITING_HUMAN" | "WITH_HUMAN" | "RESOLVED" | "ARCHIVED" | undefined;
      search?: string | undefined;
      limit: number;
    },
  ) {
    return prisma.conversation.findMany({
      where: {
        tenantId: context.tenantId,
        ...(input.status ? { status: input.status } : {}),
        ...(input.search
          ? {
              contact: {
                OR: [
                  { displayName: { contains: input.search, mode: "insensitive" } },
                  { phoneE164: { contains: input.search } },
                ],
              },
            }
          : {}),
      },
      select: {
        id: true,
        status: true,
        needsHumanReason: true,
        assignedMembershipId: true,
        updatedAt: true,
        contact: { select: { id: true, displayName: true, phoneE164: true, tags: true } },
        messages: {
          select: { body: true, sender: true, createdAt: true, status: true },
          orderBy: { createdAt: "desc" },
          take: 1,
        },
      },
      orderBy: { updatedAt: "desc" },
      take: input.limit,
    });
  }

  async get(context: TenantContext, id: string) {
    const conversation = await prisma.conversation.findFirst({
      where: { id, tenantId: context.tenantId },
      include: {
        contact: { omit: { whatsappBsuid: true, whatsappBsuidWabaId: true } },
        messages: { orderBy: { createdAt: "asc" }, take: 500 },
      },
    });
    if (!conversation) throw new AppError(404, "NOT_FOUND", "Conversa não encontrada");
    return conversation;
  }

  async assign(context: TenantContext, conversationId: string, membershipId: string | null) {
    const result = await withWhatsAppTenantLock(context.tenantId, async (tx) => {
      if (membershipId) {
        const membership = await tx.membership.findFirst({
          where: { id: membershipId, tenantId: context.tenantId, active: true },
          select: { id: true },
        });
        if (!membership) throw new AppError(404, "MEMBER_NOT_FOUND", "Membro não encontrado");
      }
      const updated = await tx.conversation.updateMany({
        where: { id: conversationId, tenantId: context.tenantId },
        data: {
          assignedMembershipId: membershipId,
          status: membershipId ? "WITH_HUMAN" : "WAITING_HUMAN",
        },
      });
      if (updated.count === 1) {
        await tx.auditLog.create({
          data: {
            tenantId: context.tenantId,
            actorUserId: context.userId,
            action: membershipId
              ? "conversation.assigned_to_human"
              : "conversation.unassigned",
            resourceType: "conversation",
            resourceId: conversationId,
            metadata: { membershipId },
          },
        });
      }
      return updated;
    });
    if (result.count !== 1) throw new AppError(404, "NOT_FOUND", "Conversa não encontrada");
    return this.get(context, conversationId);
  }

  async sendHumanMessage(context: TenantContext, conversationId: string, body: string, requestId: string) {
    const message = await outboundService.send({
      tenantId: context.tenantId, userId: context.userId,
      conversationId, body, sender: "HUMAN", requestId,
    });
    if (!message) throw new AppError(409, "WHATSAPP_SEND_BLOCKED", "Envio bloqueado pela verificação de segurança");
    return message;
  }

  async resolve(context: TenantContext, conversationId: string): Promise<void> {
    const result = await withWhatsAppTenantLock(context.tenantId, async (tx) => {
      const updated = await tx.conversation.updateMany({
        where: { id: conversationId, tenantId: context.tenantId },
        data: { status: "RESOLVED", resolvedAt: new Date(), needsHumanReason: null },
      });
      if (updated.count === 1) {
        await tx.auditLog.create({
          data: {
            tenantId: context.tenantId,
            actorUserId: context.userId,
            action: "conversation.resolved",
            resourceType: "conversation",
            resourceId: conversationId,
          },
        });
      }
      return updated;
    });
    if (result.count !== 1) throw new AppError(404, "NOT_FOUND", "Conversa não encontrada");
  }
}
