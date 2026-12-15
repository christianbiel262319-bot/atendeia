import { lockCloudinaryAssetIdentity, lockMediaIdentity, scheduleMediaCleanup } from "./media-cleanup.service.js";
import { cloudinarySignature } from "./cloudinary-signature.js";
import { CloudinaryProviderError, isCloudinaryAssetId, resolveCloudinaryAssetId } from "./cloudinary-provider.js";
export { cloudinarySignature } from "./cloudinary-signature.js";
import { env } from "../../config/env.js";
import { AppError } from "../../core/errors/app-error.js";
import { constantTimeEqual } from "../../core/security/crypto.js";
import type { TenantContext } from "../../core/tenant/tenant-context.js";
import { prisma } from "../../infra/database/prisma.js";
import type { z } from "zod";
import type { registerMediaSchema } from "./media.schemas.js";

export class MediaService {
  capabilities() {
    return {
      cloudinaryConfigured: Boolean(env.CLOUDINARY_CLOUD_NAME && env.CLOUDINARY_API_KEY && env.CLOUDINARY_API_SECRET),
    };
  }

  signature(context: TenantContext) {
    const config = cloudinaryConfig();
    const timestamp = Math.floor(Date.now() / 1_000);
    const folder = `atendeia/${context.tenantId}`;
    return {
      cloudName: config.cloudName,
      apiKey: config.apiKey,
      timestamp,
      folder,
      overwrite: "false" as const,
      signature: cloudinarySignature({ folder, overwrite: "false", timestamp }, config.apiSecret),
    };
  }

  list(context: TenantContext) {
    return prisma.mediaAsset.findMany({
      where: { tenantId: context.tenantId },
      orderBy: { createdAt: "desc" },
      take: 100,
    });
  }

  async register(context: TenantContext, input: z.infer<typeof registerMediaSchema>) {
    const config = cloudinaryConfig();
    const folder = `atendeia/${context.tenantId}/`;
    if (!input.publicId.startsWith(folder)) {
      throw new AppError(422, "INVALID_MEDIA_FOLDER", "O arquivo não pertence à pasta desta empresa");
    }
    if (!input.secureUrl.startsWith(`https://res.cloudinary.com/${config.cloudName}/`)) {
      throw new AppError(422, "INVALID_MEDIA_URL", "URL de mídia inválida");
    }
    const expected = cloudinarySignature(
      { public_id: input.publicId, version: input.version },
      config.apiSecret,
    );
    if (!constantTimeEqual(expected, input.signature.toLowerCase())) {
      throw new AppError(401, "INVALID_MEDIA_SIGNATURE", "Assinatura de mídia inválida");
    }
    // Fast rejection before remote reads; repeated under the transaction locks.
    const alreadyRetired = await prisma.mediaCleanupTask.findFirst({
      where: { tenantId: context.tenantId, publicId: input.publicId, retiredAt: { not: null } },
      select: { id: true },
    });
    if (alreadyRetired) throw new AppError(409, "MEDIA_RETIRED", "Envie a imagem novamente com um novo identificador");
    let cloudinaryAssetId: string;
    try {
      cloudinaryAssetId = await resolveCloudinaryAssetId(config, {
        tenantId: context.tenantId, publicId: input.publicId, resourceType: input.resourceType,
        secureUrl: input.secureUrl, version: input.version,
      });
    } catch (error) {
      if (error instanceof CloudinaryProviderError && error.category === "identity_mismatch") {
        throw new AppError(422, "INVALID_MEDIA_IDENTITY", "Não foi possível confirmar a identidade da mídia enviada");
      }
      throw new AppError(503, "MEDIA_PROVIDER_UNVERIFIED", "Não foi possível verificar a mídia no provedor. Tente novamente.");
    }
    const asset = await prisma.$transaction(async (tx) => {
      await lockMediaIdentity(tx, context.tenantId, input.publicId);
      await lockCloudinaryAssetIdentity(tx, cloudinaryAssetId);
      const retired = await tx.mediaCleanupTask.findFirst({
        where: { retiredAt: { not: null }, OR: [
          { tenantId: context.tenantId, publicId: input.publicId }, { cloudinaryAssetId },
        ] },
        select: { id: true },
      });
      if (retired) throw new AppError(409, "MEDIA_RETIRED", "Envie a imagem novamente com um novo identificador");
      const existing = await tx.mediaAsset.findUnique({
        where: { tenantId_publicId: { tenantId: context.tenantId, publicId: input.publicId } },
      });
      if (existing && existing.resourceType !== input.resourceType) {
        throw new AppError(409, "MEDIA_TYPE_CONFLICT", "Tipo de mídia incompatível com o registro existente");
      }
      if (existing && existing.cloudinaryAssetId !== cloudinaryAssetId) {
        throw new AppError(409, "MEDIA_IDENTITY_CONFLICT", "Use um novo identificador de mídia; o registro anterior precisa de revisão");
      }
      const alias = await tx.mediaAsset.findFirst({ where: { cloudinaryAssetId } });
      if (alias && (!existing || alias.id !== existing.id)) {
        throw new AppError(409, "MEDIA_IDENTITY_CONFLICT", "Identidade de mídia já registrada");
      }
      return tx.mediaAsset.upsert({
        where: { tenantId_publicId: { tenantId: context.tenantId, publicId: input.publicId } },
        create: {
          tenantId: context.tenantId,
          createdByUserId: context.userId,
          publicId: input.publicId,
          cloudinaryAssetId,
          secureUrl: input.secureUrl,
          resourceType: input.resourceType,
          format: input.format ?? null,
          bytes: input.bytes ?? null,
          width: input.width ?? null,
          height: input.height ?? null,
        },
        update: {
          secureUrl: input.secureUrl,
          resourceType: input.resourceType,
          format: input.format ?? null,
          bytes: input.bytes ?? null,
          width: input.width ?? null,
          height: input.height ?? null,
        },
      });
    });
    await prisma.auditLog.create({
      data: {
        tenantId: context.tenantId,
        actorUserId: context.userId,
        action: "media.registered",
        resourceType: "media_asset",
        resourceId: asset.id,
      },
    });
    return asset;
  }

  async remove(context: TenantContext, id: string): Promise<void> {
    cloudinaryConfig();
    const asset = await prisma.mediaAsset.findFirst({
      where: { id, tenantId: context.tenantId },
      include: { _count: { select: { productImages: true } } },
    });
    if (!asset) throw new AppError(404, "NOT_FOUND", "Mídia não encontrada");
    if (asset._count.productImages > 0) {
      throw new AppError(409, "MEDIA_IN_USE", "Remova a imagem dos produtos antes de excluí-la");
    }
    if (!isCloudinaryAssetId(asset.cloudinaryAssetId)) throw new AppError(409, "MEDIA_IDENTITY_UNVERIFIED", "Mídia antiga precisa de revisão de identidade antes da exclusão");
    // Queue atomically; the worker re-checks references before any provider call.
    await prisma.$transaction(async (tx) => {
      await scheduleMediaCleanup(tx, context, id);
      await tx.auditLog.create({
        data: {
          tenantId: context.tenantId, actorUserId: context.userId,
          action: "media.deletion_requested", resourceType: "media_asset", resourceId: id,
        },
      });
    });
  }
}


function cloudinaryConfig(): { cloudName: string; apiKey: string; apiSecret: string } {
  if (!env.CLOUDINARY_CLOUD_NAME || !env.CLOUDINARY_API_KEY || !env.CLOUDINARY_API_SECRET) {
    throw new AppError(503, "PROVIDER_NOT_CONFIGURED", "Cloudinary ainda não foi configurado");
  }
  return {
    cloudName: env.CLOUDINARY_CLOUD_NAME,
    apiKey: env.CLOUDINARY_API_KEY,
    apiSecret: env.CLOUDINARY_API_SECRET,
  };
}
