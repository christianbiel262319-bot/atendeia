import { randomUUID } from "node:crypto";
import { renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { env } from "../src/config/env.js";
import { prisma } from "../src/infra/database/prisma.js";
import { KnowledgeService } from "../src/modules/knowledge/knowledge.service.js";
import { productSchema } from "../src/modules/knowledge/knowledge.schemas.js";
import {
  MediaService,
  cloudinarySignature,
} from "../src/modules/media/media.service.js";
import { runMediaCleanupOnce } from "../src/modules/media/media-cleanup.service.js";
import {
  CLOUDINARY_FIXTURE_FOLDER,
  assertCloudinaryCredentials,
  assertDisposableOwnership,
  assertIsolatedNeonTarget,
  cloudinaryJson,
  disposablePublicId,
  disposableTag,
  isAssetId,
  verifyCloudinaryReadIsolation,
  type DisposableImage,
} from "../scripts/test-support/cloudinary-fixtures.js";

type Credentials = ReturnType<typeof assertCloudinaryCredentials>;

const enabled = process.env.ATENDEIA_RUN_CLOUDINARY_LIVE === "true";
const suite = enabled ? describe : describe.skip;
suite("real Cloudinary with disposable images and real PostgreSQL", () => {
  const runId = randomUUID();
  const tenantA = randomUUID();
  const tenantB = randomUUID();
  const userA = randomUUID();
  const userB = randomUUID();
  const a = { tenantId: tenantA, userId: userA, role: "OWNER" as const };
  const b = { tenantId: tenantB, userId: userB, role: "OWNER" as const };
  const owned = new Map<string, DisposableImage>();
  const attempted = new Set<string>();
  const created = new Set<string>();
  const deletionAccepted = new Set<string>();
  const removed = new Set<string>();
  const originalFetch = globalThis.fetch;
  const originalIntegrationState = env.EXTERNAL_INTEGRATIONS_ENABLED;
  const knowledge = new KnowledgeService();
  const media = new MediaService();
  let databaseVerified = false;
  let databaseFixturesCreated = false;
  let verifiedCredentials: Credentials | undefined;
  let manifestPath: string | undefined;
  let injectedFailure = false;
  let destroyRequests = 0;

  function saveManifest(initial = false) {
    if (!manifestPath) throw new Error("Missing test evidence directory");
    const content = JSON.stringify(
      {
        runId,
        attemptedPublicIds: [...attempted],
        fixtures: [...owned.values()].map((fixture) => ({
          ...fixture,
          creationConfirmed: created.has(fixture.publicId),
          removalConfirmed: removed.has(fixture.publicId),
        })),
        remaining: [...attempted].filter((id) => !removed.has(id)),
      },
      null,
      2,
    );
    if (initial) {
      writeFileSync(manifestPath, content, { flag: "wx", mode: 0o600 });
    } else {
      const temporary = `${manifestPath}.${runId}.tmp`;
      writeFileSync(temporary, content, { mode: 0o600 });
      renameSync(temporary, manifestPath);
    }
  }

  function credentialsForWrite(): Credentials {
    if (!verifiedCredentials || !databaseFixturesCreated) {
      throw new Error(
        "Live test write refused before Cloudinary and Neon verification",
      );
    }
    return verifiedCredentials;
  }

  async function providerRequest(
    credentials: Credentials,
    path: string,
    options: RequestInit,
  ) {
    try {
      return await originalFetch(
        `https://api.cloudinary.com/v1_1/${credentials.cloud}${path}`,
        { ...options, redirect: "error", signal: AbortSignal.timeout(15000) },
      );
    } catch {
      throw new Error(
        "Cloudinary test request failed before a response was received",
      );
    }
  }

  function adminGet(
    credentials: Credentials,
    path: string,
    query: Record<string, string>,
  ) {
    const authorization =
      "Basic " +
      Buffer.from(`${credentials.key}:${credentials.secret}`).toString(
        "base64",
      );
    return providerRequest(
      credentials,
      `${path}?${new URLSearchParams(query).toString()}`,
      {
        method: "GET",
        headers: { authorization },
      },
    );
  }

  async function lookup(credentials: Credentials, publicId: string) {
    const response = await adminGet(
      credentials,
      `/resources/image/upload/${encodeURIComponent(publicId)}`,
      { tags: "true" },
    );
    if (response.status === 404) {
      const { error } = await cloudinaryJson(response);
      if (
        error &&
        typeof error === "object" &&
        "message" in error &&
        typeof error.message === "string" &&
        /^(resource|asset) not found\b/iu.test(error.message)
      ) {
        return null;
      }
    }
    if (response.status !== 200) {
      throw new Error(
        `Cloudinary resource verification failed (HTTP ${response.status})`,
      );
    }
    return cloudinaryJson(response);
  }

  async function upload(tenantId: string, label: "shared" | "isolated") {
    const credentials = credentialsForWrite();
    const publicId = disposablePublicId(tenantId, runId, label);
    if (attempted.has(publicId) || (await lookup(credentials, publicId))) {
      throw new Error("Disposable public ID already used; refusing upload");
    }
    const tag = disposableTag(runId);
    const params = {
      asset_folder: CLOUDINARY_FIXTURE_FOLDER,
      public_id: publicId,
      tags: tag,
      overwrite: "false",
      timestamp: Math.floor(Date.now() / 1000),
    };
    const body = new FormData();
    for (const [key, value] of Object.entries(params))
      body.set(key, String(value));
    body.set("api_key", credentials.key);
    body.set("signature", cloudinarySignature(params, credentials.secret));
    body.set(
      "file",
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
    );
    attempted.add(publicId);
    saveManifest();
    const response = await providerRequest(credentials, "/image/upload", {
      method: "POST",
      body,
    });
    if (!response.ok) {
      const details = (
        (response.headers.get("x-cld-error") || "") +
        " " +
        (await response.text())
      )
        .slice(0, 4096)
        .toLowerCase();
      const source = response.headers.has("x-cld-error") ? "header" : "body";
      const categories = [
        [/invalid signature|signature mismatch/u, "assinatura_invalida"],
        [
          /invalid api key|invalid api secret|unknown api key/u,
          "credencial_invalida",
        ],
        [
          /(?:account|cloud|environment).*?(?:disabled|suspended|blocked|restricted)/u,
          "ambiente_restrito",
        ],
        [
          /(?:upload|uploads|uploading).*?(?:not allowed|disabled|denied|forbidden)/u,
          "upload_bloqueado",
        ],
        [/ip address|ip not allowed|ip restriction/u, "restricao_ip"],
        [/upload_preset|preset/u, "restricao_preset"],
        [
          /(?:file|image|format).*?(?:not allowed|invalid|unsupported)/u,
          "arquivo_restrito",
        ],
        [
          /not allowed|not permitted|forbidden|restriction|denied/u,
          "permissao_generica",
        ],
      ] as const;
      const category =
        categories.find(([pattern]) => pattern.test(details))?.[1] ??
        "motivo_nao_classificado";
      throw new Error(
        `Disposable upload failed (HTTP ${response.status}, category=${category}, source=${source})`,
      );
    }

    const receipt = await cloudinaryJson(response);
    const {
      asset_id: assetId,
      secure_url: secureUrl,
      version,
      signature,
    } = receipt;
    if (
      (receipt.existing !== undefined && receipt.existing !== false) ||
      receipt.public_id !== publicId ||
      !isAssetId(assetId) ||
      [...owned.values()].some((fixture) => fixture.assetId === assetId) ||
      typeof version !== "number" ||
      !Number.isSafeInteger(version) ||
      version <= 0 ||
      signature !==
        cloudinarySignature(
          { public_id: publicId, version },
          credentials.secret,
        )
    ) {
      throw new Error(
        "Invalid disposable upload receipt; manual review required",
      );
    }
    owned.set(publicId, {
      tenantId,
      runId,
      publicId,
      assetId,
      tag,
      assetFolder: CLOUDINARY_FIXTURE_FOLDER,
    });
    saveManifest();
    assertDisposableOwnership(
      publicId,
      runId,
      owned,
      await lookup(credentials, publicId),
    );
    created.add(publicId);
    saveManifest();
    if (
      typeof secureUrl !== "string" ||
      !secureUrl.startsWith(`https://res.cloudinary.com/${credentials.cloud}/`)
    ) {
      throw new Error("Invalid disposable upload delivery URL");
    }
    return {
      publicId,
      secureUrl,
      version,
      signature,
      resourceType: "image" as const,
    };
  }

  async function confirmRemoval(credentials: Credentials, publicId: string) {
    if (
      !deletionAccepted.has(publicId) ||
      (await lookup(credentials, publicId))
    ) {
      throw new Error(
        "Cloudinary did not confirm removal of the disposable image",
      );
    }
    removed.add(publicId);
    saveManifest();
  }

  async function destroyFixture(publicId: string, injectFailure = false) {
    const credentials = credentialsForWrite();
    const fixture = assertDisposableOwnership(
      publicId,
      runId,
      owned,
      await lookup(credentials, publicId),
    );
    // A fresh lookup can verify an upload whose first verification failed.
    created.add(publicId);
    saveManifest();
    if (injectFailure) {
      injectedFailure = true;
      return new Response(null, { status: 503 });
    }

    // Address the immutable asset so a replacement at the public ID cannot be deleted.
    const params = {
      asset_id: fixture.assetId,
      timestamp: Math.floor(Date.now() / 1000),
    };
    destroyRequests++;
    const response = await providerRequest(credentials, "/image/destroy", {
      method: "POST",
      body: new URLSearchParams({
        asset_id: params.asset_id,
        timestamp: String(params.timestamp),
        api_key: credentials.key,
        signature: cloudinarySignature(params, credentials.secret),
      }),
    });
    if (!response.ok || (await cloudinaryJson(response)).result !== "ok") {
      throw new Error(
        `Cloudinary destroy was not confirmed (HTTP ${response.status})`,
      );
    }
    deletionAccepted.add(publicId);
    await confirmRemoval(credentials, publicId);
    return Response.json({ result: "ok" });
  }

  async function due() {
    credentialsForWrite();
    const tasks = await prisma.mediaCleanupTask.findMany({
      where: { completedAt: null },
      select: { publicId: true, tenantId: true },
    });
    if (
      tasks.some((task) => owned.get(task.publicId)?.tenantId !== task.tenantId)
    ) {
      throw new Error(
        "Foreign pending cleanup task found; stopping the live worker test",
      );
    }
    await prisma.mediaCleanupTask.updateMany({
      where: { tenantId: { in: [tenantA, tenantB] }, completedAt: null },
      data: { nextAttemptAt: new Date(0), leasedUntil: null },
    });
  }

  beforeAll(async () => {
    const expectedDatabase = assertIsolatedNeonTarget(env.DATABASE_URL, {
      acceptanceUrl: process.env.ATENDEIA_ACCEPTANCE_DATABASE_URL,
      proxy: process.env.ATENDEIA_TEST_NEON_WS,
      branch: process.env.ATENDEIA_TEST_BRANCH_ID,
      nodeEnv: env.NODE_ENV,
      stage: env.ATENDEIA_DEPLOYMENT_STAGE,
    });
    const credentials = assertCloudinaryCredentials(
      {
        cloud: env.CLOUDINARY_CLOUD_NAME,
        key: env.CLOUDINARY_API_KEY,
        secret: env.CLOUDINARY_API_SECRET,
      },
      process.env.ATENDEIA_CLOUDINARY_EXPECTED_CLOUD,
      process.env.ATENDEIA_CLOUDINARY_TEST_KEY_SHA256,
    );
    const evidence = process.env.ATENDEIA_TEST_EVIDENCE_DIR;
    if (!evidence) throw new Error("Missing test evidence directory");
    await verifyCloudinaryReadIsolation(
      (path, query) => adminGet(credentials, path, query),
      process.env.ATENDEIA_CLOUDINARY_SAMPLE_ROOT,
    );

    databaseVerified = true;
    const [database] = await prisma.$queryRaw<
      Array<{ database: string; schema: string }>
    >`
      SELECT current_database()::text AS database, current_schema()::text AS schema
    `;
    if (
      database?.database !== expectedDatabase ||
      database.schema !== "public" ||
      (await prisma.mediaCleanupTask.count())
    ) {
      throw new Error(
        "Live validation requires the exclusive Neon database and an empty cleanup queue",
      );
    }
    manifestPath = resolve(evidence, "cloudinary-manifest.json");
    saveManifest(true);
    verifiedCredentials = credentials;
    await prisma.$transaction(async (tx) => {
      for (const [tenantId, userId] of [
        [tenantA, userA],
        [tenantB, userB],
      ] as const) {
        await tx.tenant.create({
          data: {
            id: tenantId,
            name: "Disposable Cloudinary test",
            slug: `cloudinary-live-${tenantId}`,
          },
        });
        await tx.user.create({
          data: {
            id: userId,
            email: `${userId}@example.test`,
            passwordHash: "not-a-valid-login",
            fullName: "Disposable Cloudinary test",
          },
        });
      }
    });
    databaseFixturesCreated = true;

    env.EXTERNAL_INTEGRATIONS_ENABLED = true;
    globalThis.fetch = async (input, init) => {
      const address =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      if (
        address !==
          `https://api.cloudinary.com/v1_1/${credentials.cloud}/image/destroy` ||
        init?.method !== "POST" ||
        !(init.body instanceof URLSearchParams)
      ) {
        throw new Error(
          "Live fixture guard rejected an unexpected provider request",
        );
      }
      const publicIds = init.body.getAll("public_id");
      const [publicId] = publicIds;
      const timestamp = init.body.get("timestamp");
      if (
        !publicId ||
        publicIds.length !== 1 ||
        !owned.has(publicId) ||
        deletionAccepted.has(publicId)
      ) {
        throw new Error(
          "Refusing deletion outside a pending disposable upload receipt",
        );
      }
      if (
        init.body.size !== 4 ||
        init.body.get("api_key") !== credentials.key ||
        !timestamp ||
        !/^\d+$/u.test(timestamp) ||
        init.body.get("signature") !==
          cloudinarySignature(
            { public_id: publicId, timestamp },
            credentials.secret,
          )
      ) {
        throw new Error(
          "Live fixture guard rejected an invalid worker signature",
        );
      }
      return destroyFixture(
        publicId,
        publicId === disposablePublicId(tenantA, runId, "shared") &&
          !injectedFailure,
      );
    };
  }, 120000);

  afterAll(async () => {
    globalThis.fetch = originalFetch;
    env.EXTERNAL_INTEGRATIONS_ENABLED = originalIntegrationState;
    try {
      if (!databaseFixturesCreated) return;
      const credentials = credentialsForWrite();
      for (const publicId of owned.keys()) {
        if (removed.has(publicId)) continue;
        try {
          if (deletionAccepted.has(publicId))
            await confirmRemoval(credentials, publicId);
          else await destroyFixture(publicId);
        } catch {
          // Keep the attempted ID in the manifest for review when evidence is inconclusive.
        }
      }
      await prisma.$transaction(async (tx) => {
        const tenants = { tenantId: { in: [tenantA, tenantB] } };
        await tx.product.deleteMany({ where: tenants });
        await tx.mediaAsset.deleteMany({ where: tenants });
        await tx.mediaCleanupTask.deleteMany({ where: tenants });
        await tx.tenant.deleteMany({ where: { id: tenants.tenantId } });
        await tx.user.deleteMany({ where: { id: { in: [userA, userB] } } });
      });
      if ([...attempted].some((id) => !removed.has(id))) {
        throw new Error(
          "Disposable assets may remain; inspect the manifest before any manual cleanup",
        );
      }
    } finally {
      if (databaseVerified) await prisma.$disconnect();
    }
  }, 120000);

  it("preserves shared images, retries a provider failure, deletes only fixtures and isolates tenants", async () => {
    const uploadedA = await upload(tenantA, "shared"),
      uploadedB = await upload(tenantB, "isolated");
    const assetA = await media.register(a, uploadedA),
      assetB = await media.register(b, uploadedB);
    const first = await knowledge.createProduct(
      a,
      productSchema.parse({
        name: "Disposable A1",
        description: "Test",
        imageAssetId: assetA.id,
      }),
    );
    const shared = await knowledge.createProduct(
      a,
      productSchema.parse({
        name: "Disposable A2",
        description: "Test",
        imageAssetId: assetA.id,
      }),
    );
    const isolated = await knowledge.createProduct(
      b,
      productSchema.parse({
        name: "Disposable B",
        description: "Test",
        imageAssetId: assetB.id,
      }),
    );
    await expect(
      knowledge.createProduct(
        b,
        productSchema.parse({
          name: "Forbidden",
          description: "Test",
          imageAssetId: assetA.id,
        }),
      ),
    ).rejects.toMatchObject({ code: "INVALID_IMAGE" });
    await expect(media.remove(b, assetA.id)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await knowledge.updateProduct(a, first.id, { imageAssetId: null });
    await due();
    await runMediaCleanupOnce();
    expect(destroyRequests).toBe(0);
    expect(
      await lookup(credentialsForWrite(), uploadedA.publicId),
    ).not.toBeNull();
    await knowledge.remove(a, "product", shared.id);
    await due();
    await runMediaCleanupOnce();
    const failed = await prisma.mediaCleanupTask.findFirstOrThrow({
      where: { tenantId: tenantA, mediaAssetId: assetA.id },
    });
    expect(injectedFailure).toBe(true);
    expect(failed.retiredAt).not.toBeNull();
    expect(failed.completedAt).toBeNull();
    expect(
      await lookup(credentialsForWrite(), uploadedA.publicId),
    ).not.toBeNull();
    await expect(media.register(a, uploadedA)).rejects.toMatchObject({
      code: "MEDIA_RETIRED",
    });
    await prisma.$disconnect();
    await due();
    await runMediaCleanupOnce();
    expect(await lookup(credentialsForWrite(), uploadedA.publicId)).toBeNull();
    expect(
      (
        await prisma.mediaCleanupTask.findUniqueOrThrow({
          where: { id: failed.id },
        })
      ).completedAt,
    ).not.toBeNull();
    expect(
      await lookup(credentialsForWrite(), uploadedB.publicId),
    ).not.toBeNull();
    expect(
      (await prisma.product.findUniqueOrThrow({ where: { id: isolated.id } }))
        .imageAssetId,
    ).toBe(assetB.id);
    await knowledge.remove(b, "product", isolated.id);
    await due();
    await runMediaCleanupOnce();
    expect(await lookup(credentialsForWrite(), uploadedB.publicId)).toBeNull();
    const isolatedTask = await prisma.mediaCleanupTask.findFirstOrThrow({
      where: { tenantId: tenantB, mediaAssetId: assetB.id },
    });
    expect(isolatedTask.completedAt).not.toBeNull();
    expect(destroyRequests).toBe(2);
    expect(removed).toEqual(new Set([uploadedA.publicId, uploadedB.publicId]));
  }, 180000);
});
