import { cloudinarySignature } from "./cloudinary-signature.js";

export type CloudinaryCredentials = { cloudName: string; apiKey: string; apiSecret: string };
export type CloudinaryIdentity = { tenantId: string; publicId: string; resourceType: string; cloudinaryAssetId: string };
export type CloudinaryReceipt = Omit<CloudinaryIdentity, "cloudinaryAssetId"> & { version: number; secureUrl: string };
export class CloudinaryProviderError extends Error {
  constructor(readonly stage: string, readonly category: string, readonly http: number | null = null) {
    super(`Cloudinary ${stage}: ${category}${http === null ? "" : ` (HTTP ${http})`}`);
    this.name = "CloudinaryProviderError";
  }
}
export function isCloudinaryAssetId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/u.test(value);
}
function identityGuard(x: Omit<CloudinaryIdentity, "cloudinaryAssetId">) {
  if (!x.tenantId || !x.publicId.startsWith(`atendeia/${x.tenantId}/`) ||
      x.publicId.length > 240 || !["image", "video", "raw"].includes(x.resourceType)) {
    throw new CloudinaryProviderError("identity", "invalid_identity");
  }
}
function root(c: CloudinaryCredentials) {
  if (!/^[A-Za-z0-9_-]+$/u.test(c.cloudName) || !c.apiKey || !c.apiSecret) {
    throw new CloudinaryProviderError("identity", "invalid_configuration");
  }
  return `https://api.cloudinary.com/v1_1/${encodeURIComponent(c.cloudName)}`;
}
function category(status: number): string {
  if (status === 401) return "authentication";
  if (status === 403) return "permission";
  if (status === 400) return "invalid_request";
  if (status === 404) return "not_found_unconfirmed";
  if (status === 429) return "rate_limit";
  if (status >= 500) return "provider_error";
  return "unexpected_http";
}
function record(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : null;
}
async function request(c: CloudinaryCredentials, path: string, init: RequestInit, stage: string, transport: typeof fetch) {
  const url = root(c) + path;
  let response: Response;
  try {
    response = await transport(url, { ...init, redirect: "error", signal: AbortSignal.timeout(15_000) });
  } catch {
    throw new CloudinaryProviderError(stage, "transport");
  }
  let payload: Record<string, unknown> | null;
  try { payload = record(await response.json()); }
  catch { throw new CloudinaryProviderError(stage, response.ok ? "invalid_response" : category(response.status), response.status); }
  return { status: response.status, payload };
}
async function lookup(c: CloudinaryCredentials, path: string, stage: string, transport: typeof fetch) {
  const { status, payload } = await request(c, path, {
    method: "GET",
    headers: { authorization: "Basic " + Buffer.from(`${c.apiKey}:${c.apiSecret}`).toString("base64") },
  }, stage, transport);
  if (status === 404) {
    const error = record(payload?.error);
    if (typeof error?.message === "string" && /^(resource|asset) not found\b/iu.test(error.message)) return null;
  }
  if (status !== 200 || !payload) throw new CloudinaryProviderError(stage, status === 200 ? "invalid_response" : category(status), status);
  return payload;
}
function byPublic(x: Omit<CloudinaryIdentity, "cloudinaryAssetId">) {
  return `/resources/${x.resourceType}/upload/${encodeURIComponent(x.publicId)}`;
}
function byAsset(x: CloudinaryIdentity) { return `/resources/${encodeURIComponent(x.cloudinaryAssetId)}`; }
function matches(remote: Record<string, unknown>, x: CloudinaryIdentity) {
  return remote.asset_id === x.cloudinaryAssetId && remote.public_id === x.publicId &&
    remote.resource_type === x.resourceType && remote.type === "upload";
}

// Never trust a client-provided asset_id. The signed public_id/version receipt
// is verified by MediaService before this authenticated Admin API lookup.
export async function resolveCloudinaryAssetId(c: CloudinaryCredentials, x: CloudinaryReceipt, transport: typeof fetch = globalThis.fetch): Promise<string> {
  identityGuard(x);
  if (!Number.isSafeInteger(x.version) || x.version <= 0 || !x.secureUrl.startsWith(`https://res.cloudinary.com/${c.cloudName}/`)) {
    throw new CloudinaryProviderError("registration", "invalid_receipt");
  }
  const remote = await lookup(c, byPublic(x), "registration", transport);
  if (!remote || !isCloudinaryAssetId(remote.asset_id) || remote.public_id !== x.publicId ||
      remote.version !== x.version || remote.secure_url !== x.secureUrl ||
      remote.resource_type !== x.resourceType || remote.type !== "upload") {
    throw new CloudinaryProviderError("registration", "identity_mismatch");
  }
  return remote.asset_id;
}

// The only destructive operation is the immutable-ID endpoint proven in run
// 49338351340. No fallback to public ID, bulk deletion, or elevated credentials.
export async function destroyVerifiedCloudinaryAsset(c: CloudinaryCredentials, x: CloudinaryIdentity, transport: typeof fetch = globalThis.fetch): Promise<void> {
  identityGuard(x);
  if (!isCloudinaryAssetId(x.cloudinaryAssetId)) throw new CloudinaryProviderError("identity", "missing_immutable_id");
  const before = await lookup(c, byAsset(x), "pre_destroy_asset", transport);
  const beforePublic = await lookup(c, byPublic(x), "pre_destroy_public", transport);
  if ((before === null) !== (beforePublic === null) ||
      (before !== null && !matches(before, x)) || (beforePublic !== null && !matches(beforePublic, x))) {
    throw new CloudinaryProviderError("pre_destroy", "identity_mismatch");
  }
  // Both explicit not-found responses may reflect a prior successful attempt.
  // Still require an authenticated destroy acknowledgement and two post-checks.
  const timestamp = Math.floor(Date.now() / 1_000);
  const body = new URLSearchParams({ asset_id: x.cloudinaryAssetId, timestamp: String(timestamp), api_key: c.apiKey,
    signature: cloudinarySignature({ asset_id: x.cloudinaryAssetId, timestamp }, c.apiSecret) });
  const { status, payload } = await request(c, "/asset/destroy", { method: "POST", body,
    headers: { "content-type": "application/x-www-form-urlencoded" } }, "destroy", transport);
  if (status !== 200) throw new CloudinaryProviderError("destroy", category(status), status);
  if (payload?.result !== "ok" && !(before === null && beforePublic === null && payload?.result === "not found")) {
    throw new CloudinaryProviderError("destroy", "unconfirmed_result", status);
  }
  const after = await lookup(c, byAsset(x), "post_destroy_asset", transport);
  const afterPublic = await lookup(c, byPublic(x), "post_destroy_public", transport);
  if (after !== null || afterPublic !== null) throw new CloudinaryProviderError("post_destroy", "absence_not_confirmed");
}
