BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
-- Additive only. Never infer an immutable identity from a legacy public ID.
ALTER TABLE "MediaAsset" ADD COLUMN "cloudinaryAssetId" VARCHAR(128);
ALTER TABLE "MediaCleanupTask" ADD COLUMN "cloudinaryAssetId" VARCHAR(128);
CREATE UNIQUE INDEX "MediaAsset_cloudinaryAssetId_key" ON "MediaAsset"("cloudinaryAssetId");
CREATE UNIQUE INDEX "MediaCleanupTask_cloudinaryAssetId_key" ON "MediaCleanupTask"("cloudinaryAssetId");
COMMIT;
