import { createHash, timingSafeEqual } from "node:crypto";

export const CLOUDINARY_FIXTURE_FOLDER = "atendeia-homologacao";
const cloudName = "oycy40sg"; // Product environment confirmed by isolation V4.
const databaseName = "atendeia_homologacao";
const databaseHost = "ep-aged-sea-afmt0kin.c-2.us-west-2.aws.neon.tech";
const databaseBranch = "br-red-term-aft504d9";
const uuid =
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const labels = ["shared", "isolated"] as const;
type FixtureLabel = (typeof labels)[number];

export type DisposableImage = {
  tenantId: string;
  runId: string;
  publicId: string;
  assetId: string;
  assetFolder: string;
  tag: string;
};

export function disposablePublicId(
  tenantId: string,
  runId: string,
  label: FixtureLabel,
) {
  if (!uuid.test(tenantId) || !uuid.test(runId) || !labels.includes(label)) {
    throw new Error("Invalid disposable fixture identity");
  }
  return `atendeia/${tenantId}/homologation-${runId}/${label}`;
}

export function disposableTag(runId: string) {
  if (!uuid.test(runId)) throw new Error("Invalid fixture run");
  return `atendeia_hml_${runId}`;
}

export function isDisposablePublicId(
  publicId: unknown,
  runId: unknown,
): publicId is string {
  if (
    typeof publicId !== "string" ||
    typeof runId !== "string" ||
    !uuid.test(runId)
  ) {
    return false;
  }
  const [, tenant, , label] = publicId.split("/");
  return (
    typeof tenant === "string" &&
    uuid.test(tenant) &&
    (label === "shared" || label === "isolated") &&
    publicId === disposablePublicId(tenant, runId, label)
  );
}

export function isAssetId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/u.test(value);
}

export function isDisposableFixture(
  value: unknown,
  publicId: unknown,
  runId: unknown,
): value is DisposableImage {
  if (
    !value ||
    typeof value !== "object" ||
    typeof runId !== "string" ||
    !isDisposablePublicId(publicId, runId)
  ) {
    return false;
  }
  const fixture = value as Partial<DisposableImage>;
  return (
    fixture.runId === runId &&
    fixture.publicId === publicId &&
    fixture.assetFolder === CLOUDINARY_FIXTURE_FOLDER &&
    isAssetId(fixture.assetId) &&
    publicId.split("/")[1] === fixture.tenantId &&
    fixture.tag === disposableTag(runId)
  );
}

export function assertDisposableOwnership(
  publicId: string,
  runId: string,
  owned: ReadonlyMap<string, DisposableImage>,
  remote: Record<string, unknown> | null,
): DisposableImage {
  const fixture = owned.get(publicId);
  if (!isDisposableFixture(fixture, publicId, runId)) {
    throw new Error("Refusing an asset outside this run's disposable manifest");
  }
  if (
    !remote ||
    remote.asset_folder !== fixture.assetFolder ||
    remote.public_id !== fixture.publicId ||
    remote.asset_id !== fixture.assetId ||
    remote.resource_type !== "image" ||
    remote.type !== "upload" ||
    !Array.isArray(remote.tags) ||
    !remote.tags.includes(fixture.tag)
  ) {
    throw new Error(
      "Remote identity does not match the disposable upload receipt",
    );
  }
  return fixture;
}

export function assertCloudinaryCredentials(
  credentials: {
    cloud?: string | undefined;
    key?: string | undefined;
    secret?: string | undefined;
  },
  expectedCloud: string | undefined,
  expectedKeySha256: string | undefined,
) {
  const { cloud, key, secret } = credentials;
  if (
    cloud !== cloudName ||
    expectedCloud !== cloudName ||
    !key ||
    !/^\d+$/u.test(key) ||
    !secret ||
    !expectedKeySha256 ||
    !/^[a-f0-9]{64}$/u.test(expectedKeySha256) ||
    !timingSafeEqual(
      createHash("sha256").update(key).digest(),
      Buffer.from(expectedKeySha256, "hex"),
    )
  ) {
    throw new Error(
      "Cloudinary test key and product environment are not confirmed",
    );
  }
  return { cloud, key, secret };
}

const databaseOptions: ReadonlyMap<string, readonly string[]> = new Map([
  ["sslmode", ["require", "verify-ca", "verify-full"]],
  ["channel_binding", ["prefer", "require"]],
  ["schema", ["public"]],
]);

export function assertIsolatedNeonTarget(
  databaseUrl: string,
  runtime: {
    acceptanceUrl?: string | undefined;
    proxy?: string | undefined;
    branch?: string | undefined;
    nodeEnv: string;
    stage: string;
  },
) {
  const url = URL.parse(databaseUrl);
  if (
    !url ||
    !["postgresql:", "postgres:"].includes(url.protocol) ||
    url.hostname !== databaseHost ||
    url.pathname !== `/${databaseName}` ||
    (url.port !== "" && url.port !== "5432") ||
    url.hash !== "" ||
    !url.username ||
    !url.password ||
    [...url.searchParams].some(
      ([key, value]) =>
        url.searchParams.getAll(key).length !== 1 ||
        !databaseOptions.get(key)?.includes(value),
    ) ||
    runtime.acceptanceUrl !== databaseUrl ||
    runtime.proxy !== "true" ||
    runtime.branch !== databaseBranch ||
    runtime.nodeEnv !== "test" ||
    runtime.stage !== "homologation"
  ) {
    throw new Error(
      "Live provider validation is restricted to the isolated Neon test runtime",
    );
  }
  return databaseName;
}

export async function cloudinaryJson(
  response: Response,
): Promise<Record<string, unknown>> {
  const data: unknown = await response.json().catch(() => null);
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error("Invalid Cloudinary response");
  }
  return data as Record<string, unknown>;
}

export async function verifyCloudinaryReadIsolation(
  get: (path: string, params: Record<string, string>) => Promise<Response>,
  sampleRoot: string | undefined,
) {
  const sampleName = sampleRoot
    ?.normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase();
  if (
    !sampleRoot ||
    !/^[\p{L}\p{M}]+$/u.test(sampleRoot) ||
    !sampleName ||
    !["samples", "sample", "amostras", "amostra"].includes(sampleName)
  ) {
    throw new Error("Missing sample folder reference from isolation V4");
  }

  async function assertEmpty(
    response: Response,
    search: boolean,
    allowForbidden = false,
  ) {
    if (allowForbidden && response.status === 403) {
      await response.body?.cancel();
      return;
    }
    if (response.status !== 200) {
      await response.body?.cancel();
      throw new Error(
        `Cloudinary isolation verification failed (HTTP ${response.status})`,
      );
    }
    const data = await cloudinaryJson(response);
    if (
      !Array.isArray(data.resources) ||
      data.resources.length !== 0 ||
      data.next_cursor != null ||
      (search && data.total_count !== 0)
    ) {
      throw new Error(
        "Cloudinary read isolation or empty fixture folder could not be confirmed",
      );
    }
  }

  const exact = (folder: string) => `asset_folder="${folder}"`;
  const descendants = (folder: string) => `asset_folder:${folder}/*`;
  const search = (expression: string) =>
    get("/resources/search", { expression, max_results: "1" });

  await assertEmpty(
    await get("/resources/by_asset_folder", {
      asset_folder: CLOUDINARY_FIXTURE_FOLDER,
      max_results: "1",
    }),
    false,
  );
  await assertEmpty(await search(exact(CLOUDINARY_FIXTURE_FOLDER)), true);
  for (const expression of [
    exact("atendeia"),
    descendants("atendeia"),
    exact(sampleRoot),
    descendants(sampleRoot),
  ]) {
    await assertEmpty(await search(expression), true, true);
  }
}
