import type { Prisma } from "../../generated/prisma/client.js";
import { prisma } from "../../infra/database/prisma.js";
import { AppError } from "../../core/errors/app-error.js";
import { env } from "../../config/env.js";
import { createHash } from "node:crypto";

// Until the data model explicitly supports multiple channels, serialize mutations
// affecting the tenant's single WhatsApp connection and conversation delivery.
export function withWhatsAppTenantLock<T>(
  tenantId: string,
  run: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`whatsapp-tenant:${tenantId}`}, 0))::text`;
    return run(tx);
  }, { maxWait: 5_000, timeout: 25_000 });
}

export async function lockWhatsAppNumber(tx: Prisma.TransactionClient, phoneNumberId: string) {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`whatsapp-number:${phoneNumberId}`}, 0))::text`;
}

export function assertWhatsAppEnabled() {
  if (!env.EXTERNAL_INTEGRATIONS_ENABLED || !env.META_APP_SECRET || !env.WHATSAPP_WEBHOOK_VERIFY_TOKEN) {
    throw new AppError(503, "WHATSAPP_DISABLED", "A integração WhatsApp não está habilitada ou configurada neste ambiente");
  }
}

export async function requireSingleConnection(
  tx: Prisma.TransactionClient,
  tenantId: string,
  expectedPhone?: string,
  expectedWaba?: string,
) {
  const connections = await tx.whatsAppConnection.findMany({
    where: { tenantId },
    take: 2,
    select: {
      id: true, phoneNumberId: true, businessAccountId: true, accessTokenSecretId: true,
      status: true, tenant: { select: { status: true } },
    },
  });
  const connection = connections[0];
  if (connections.length !== 1 || !connection ||
      connection.status !== "CONNECTED" || connection.tenant.status !== "ACTIVE" ||
      !connection.accessTokenSecretId ||
      (expectedPhone !== undefined && connection.phoneNumberId !== expectedPhone) ||
      (expectedWaba !== undefined && connection.businessAccountId !== expectedWaba)) {
    throw new AppError(409, "WHATSAPP_SCOPE_MISMATCH", "Conexão WhatsApp única e ativa não confirmada");
  }
  return connection;
}

// An internal UUID is stable for a single operation, without treating it as
// a Meta-issued message ID or requiring a schema migration.
export function outboundIntentId(tenantId: string, source: "AI" | "HUMAN", operationId: string): string {
  const bytes = createHash("sha256").update(JSON.stringify(["atendeia-wa-v1", tenantId, source, operationId])).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x80;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
