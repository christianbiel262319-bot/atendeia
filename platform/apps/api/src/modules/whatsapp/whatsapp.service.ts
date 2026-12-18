import type { Prisma } from "../../generated/prisma/client.js";
import { AppError, forbidden } from "../../core/errors/app-error.js";
import { encryptSecret, sha256 } from "../../core/security/crypto.js";
import type { TenantContext } from "../../core/tenant/tenant-context.js";
import { prisma } from "../../infra/database/prisma.js";
import { getWebhookQueue } from "../../infra/queues/queues.js";
import { MetaWhatsAppClient } from "./meta.client.js";
import { metaWebhookSchema } from "./whatsapp.schemas.js";
import { assertWhatsAppEnabled, lockWhatsAppNumber, withWhatsAppTenantLock } from "./whatsapp-scope.js";

const metaClient = new MetaWhatsAppClient();

export class WhatsAppService {
  async connect(
    context: TenantContext,
    input: { phoneNumberId: string; businessAccountId: string; accessToken: string },
  ) {
    assertWhatsAppEnabled();
    // Reject an already-owned number before any external query, then repeat
    // ownership checks inside locks before storing or replacing the token.
    const existing = await prisma.whatsAppConnection.findUnique({
      where: { phoneNumberId: input.phoneNumberId },
      select: { tenantId: true },
    });
    if (existing && existing.tenantId !== context.tenantId) {
      throw forbidden("Este número já está vinculado a outra empresa");
    }

    const inspected = await metaClient.inspectPhoneNumber(input.phoneNumberId, input.accessToken);
    if (inspected.id !== input.phoneNumberId) {
      throw new AppError(409, "META_NUMBER_MISMATCH", "A identidade do número não corresponde à solicitada");
    }
    await metaClient.assertPhoneInBusinessAccount(input.phoneNumberId, input.businessAccountId, input.accessToken);

    return withWhatsAppTenantLock(context.tenantId, async (tx) => {
      await lockWhatsAppNumber(tx, input.phoneNumberId);
      const tenant = await tx.tenant.findUnique({ where: { id: context.tenantId }, select: { status: true } });
      const actor = await tx.membership.findUnique({
        where: { tenantId_userId: { tenantId: context.tenantId, userId: context.userId } },
        select: { active: true, role: true },
      });
      if (tenant?.status !== "ACTIVE" || !actor?.active || !["OWNER", "ADMIN"].includes(actor.role)) throw forbidden();
      const owner = await tx.whatsAppConnection.findUnique({ where: { phoneNumberId: input.phoneNumberId } });
      if (owner && owner.tenantId !== context.tenantId) throw forbidden("Este número já está vinculado a outra empresa");
      const connections = await tx.whatsAppConnection.findMany({ where: { tenantId: context.tenantId }, take: 2 });
      if (connections.length > 1 || connections.some(c => c.phoneNumberId !== input.phoneNumberId ||
          c.businessAccountId !== input.businessAccountId)) {
        throw new AppError(409, "WHATSAPP_SINGLE_NUMBER_REQUIRED", "A empresa já possui um número ou conta comercial diferente. Revise a conexão antes de continuar.");
      }
      const secret = await tx.tenantSecret.upsert({
        where: { tenantId_type: { tenantId: context.tenantId, type: "WHATSAPP_ACCESS_TOKEN" } },
        create: {
          tenantId: context.tenantId,
          type: "WHATSAPP_ACCESS_TOKEN",
          ciphertext: encryptSecret(input.accessToken),
          lastFour: input.accessToken.slice(-4),
        },
        update: {
          ciphertext: encryptSecret(input.accessToken),
          lastFour: input.accessToken.slice(-4),
        },
      });
      const connectionData = {
        displayPhoneNumber: inspected.display_phone_number ?? null,
        accessTokenSecretId: secret.id,
        status: "CONNECTED" as const,
        connectedAt: new Date(),
      };
      const select = { id: true, phoneNumberId: true, displayPhoneNumber: true, status: true, connectedAt: true } as const;
      const connection = owner
        ? await tx.whatsAppConnection.update({
          where: { id: owner.id, tenantId: context.tenantId },
          data: connectionData, select,
        })
        : await tx.whatsAppConnection.create({
          data: { ...connectionData, tenantId: context.tenantId, phoneNumberId: input.phoneNumberId, businessAccountId: input.businessAccountId },
          select,
        });
      await tx.auditLog.create({
        data: {
          tenantId: context.tenantId,
          actorUserId: context.userId,
          action: "whatsapp.connected",
          resourceType: "whatsapp_connection",
          resourceId: connection.id,
        },
      });
      return connection;
    });
  }

  async getConnection(context: TenantContext) {
    const connections = await prisma.whatsAppConnection.findMany({
      where: { tenantId: context.tenantId },
      take: 2,
      select: { id: true, phoneNumberId: true, businessAccountId: true, displayPhoneNumber: true, status: true, connectedAt: true },
    });
    if (connections.length > 1) throw new AppError(409, "WHATSAPP_SINGLE_NUMBER_REQUIRED", "Mais de um número vinculado: revise a conexão");
    return connections[0] ?? null;
  }

  async acceptWebhook(rawBody: Buffer): Promise<{ accepted: number; ignored: number }> {
    assertWhatsAppEnabled();
    const payload = metaWebhookSchema.parse(JSON.parse(rawBody.toString("utf8")));
    let accepted = 0;
    let ignored = 0;

    for (const entry of payload.entry) {
      for (const change of entry.changes) {
        if (change.field !== "messages") { ignored += 1; continue; }
        const connection = await prisma.whatsAppConnection.findUnique({
          where: { phoneNumberId: change.value.metadata.phone_number_id },
          select: { tenantId: true, status: true, businessAccountId: true, tenant: { select: { status: true } } },
        });
        if (!connection || connection.status !== "CONNECTED" || connection.tenant.status !== "ACTIVE" ||
            connection.businessAccountId !== entry.id) {
          ignored += 1;
          continue;
        }

        const events = [
          ...(change.value.messages ?? []).map((message) => ({
            externalEventId: `message:${message.id}`,
            eventType: "message",
          })),
          ...(change.value.statuses ?? []).map((status) => ({
            externalEventId: `status:${status.id}:${status.status}:${status.timestamp ?? "unknown"}`,
            eventType: `status.${status.status}`,
          })),
        ];

        for (const event of events) {
          const createResult = await prisma.webhookEvent.createMany({
            data: [{
              tenantId: connection.tenantId,
              externalEventId: event.externalEventId,
              eventType: event.eventType,
              payloadHash: sha256(rawBody.toString("utf8")),
              payload: { ...change.value, _atendeiaBusinessAccountId: entry.id } as Prisma.InputJsonValue,
            }],
            skipDuplicates: true,
          });
          const stored = await prisma.webhookEvent.findUniqueOrThrow({
            where: {
              tenantId_externalEventId: {
                tenantId: connection.tenantId,
                externalEventId: event.externalEventId,
              },
            },
            select: { id: true, status: true },
          });
          if (createResult.count === 0 && ["PROCESSED", "IGNORED"].includes(stored.status)) {
            ignored += 1;
            continue;
          }
          await getWebhookQueue().add(
            event.eventType,
            { tenantId: connection.tenantId, webhookEventId: stored.id },
            { jobId: stored.id },
          );
          accepted += 1;
        }
      }
    }
    return { accepted, ignored };
  }
}
