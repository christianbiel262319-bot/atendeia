import { describe, it, expect } from "vitest";
import { cloudinarySignature } from "../src/modules/media/cloudinary-signature.js";
import { destroyVerifiedCloudinaryAsset, resolveCloudinaryAssetId } from "../src/modules/media/cloudinary-provider.js";

const config = { cloudName: "test", apiKey: "fake-key", apiSecret: "fake-secret" };
const identity = { tenantId: "tenant-a", publicId: "atendeia/tenant-a/image", resourceType: "image", cloudinaryAssetId: "immutable_a" };
const receipt = { ...identity, version: 123, secureUrl: "https://res.cloudinary.com/test/image/upload/v123/atendeia/tenant-a/image.png" };
const remote = { asset_id: identity.cloudinaryAssetId, public_id: identity.publicId, resource_type: "image", type: "upload", version: receipt.version, secure_url: receipt.secureUrl };
const missing = () => Response.json({ error: { message: "Resource not found" } }, { status: 404 });
const match = () => Response.json(remote);
function simulate(responses: Array<() => Response | Promise<Response>>) {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  const transport: typeof fetch = (input, init) => {
    calls.push({ url: typeof input === "string" ? input : input instanceof URL ? input.href : input.url, init });
    const next = responses.shift();
    if (!next) throw new Error("Unexpected simulated request");
    return Promise.resolve(next());
  };
  return { transport, calls };
}
const accepted = () => Response.json({ result: "ok" });

describe("Cloudinary immutable identity: no live network", () => {
  it("resolves the immutable ID only from the authenticated matching provider receipt", async () => {
    const s = simulate([match]);
    await expect(resolveCloudinaryAssetId(config, receipt, s.transport)).resolves.toBe(identity.cloudinaryAssetId);
    expect(s.calls[0]?.url).toBe("https://api.cloudinary.com/v1_1/test/resources/image/upload/atendeia%2Ftenant-a%2Fimage");
    expect(s.calls[0]?.init?.method).toBe("GET");
    expect(s.calls[0]?.init?.redirect).toBe("error");
  });
  it.each([{ version: 456 }, { secure_url: "https://other.invalid/" }, { public_id: "atendeia/other/image" }, { resource_type: "video" }, { type: "private" }, { asset_id: "" }])("rejects mismatching provider receipts %j", async (changes) => {
    const s = simulate([() => Response.json({ ...remote, ...changes })]);
    await expect(resolveCloudinaryAssetId(config, receipt, s.transport)).rejects.toMatchObject({ category: "identity_mismatch" });
  });
  it("uses exactly the endpoint and signature validated by the recovery workflow", async () => {
    const s = simulate([match, match, accepted, missing, missing]);
    await destroyVerifiedCloudinaryAsset(config, identity, s.transport);
    expect(s.calls.map(c => c.init?.method)).toEqual(["GET", "GET", "POST", "GET", "GET"]);
    const call = s.calls[2]!;
    expect(call.url).toBe("https://api.cloudinary.com/v1_1/test/asset/destroy");
    expect(call.init?.redirect).toBe("error");
    const params = call.init?.body as URLSearchParams;
    expect(params.size).toBe(4);
    expect(params.has("public_id")).toBe(false);
    expect(params.get("asset_id")).toBe(identity.cloudinaryAssetId);
    expect(params.get("signature")).toBe(cloudinarySignature({ asset_id: identity.cloudinaryAssetId, timestamp: params.get("timestamp")! }, config.apiSecret));
  });
  it("blocks a legacy record before network access", async () => {
    const s = simulate([]);
    await expect(destroyVerifiedCloudinaryAsset(config, { ...identity, cloudinaryAssetId: "" }, s.transport)).rejects.toMatchObject({ category: "missing_immutable_id" });
    expect(s.calls).toHaveLength(0);
  });
  it("blocks another tenant before network access", async () => {
    const s = simulate([]);
    await expect(destroyVerifiedCloudinaryAsset(config, { ...identity, tenantId: "other" }, s.transport)).rejects.toMatchObject({ category: "invalid_identity" });
    expect(s.calls).toHaveLength(0);
  });
  it("blocks replacement at the public ID", async () => {
    const s = simulate([missing, () => Response.json({ ...remote, asset_id: "replacement" })]);
    await expect(destroyVerifiedCloudinaryAsset(config, identity, s.transport)).rejects.toMatchObject({ category: "identity_mismatch" });
    expect(s.calls).toHaveLength(2);
  });
  it("blocks renamed immutable asset", async () => {
    const s = simulate([() => Response.json({ ...remote, public_id: "atendeia/other/image" }), missing]);
    await expect(destroyVerifiedCloudinaryAsset(config, identity, s.transport)).rejects.toMatchObject({ category: "identity_mismatch" });
    expect(s.calls).toHaveLength(2);
  });
  it.each([[401, "authentication"], [403, "permission"], [400, "invalid_request"], [429, "rate_limit"], [503, "provider_error"]] as const)("fails closed on HTTP %s", async (status, category) => {
    const s = simulate([match, match, () => Response.json({ error: { message: "private provider text" } }, { status })]);
    await expect(destroyVerifiedCloudinaryAsset(config, identity, s.transport)).rejects.toMatchObject({ stage: "destroy", category, http: status });
    expect(s.calls).toHaveLength(3);
  });
  it("rejects generic 404 rather than treating it as absence", async () => {
    const s = simulate([() => Response.json({ error: { message: "hidden" } }, { status: 404 })]);
    await expect(destroyVerifiedCloudinaryAsset(config, identity, s.transport)).rejects.toMatchObject({ category: "not_found_unconfirmed" });
    expect(s.calls).toHaveLength(1);
  });
  it("does not treat an ambiguous successful POST as deletion", async () => {
    const s = simulate([match, match, () => Response.json({ result: "not found" })]);
    await expect(destroyVerifiedCloudinaryAsset(config, identity, s.transport)).rejects.toMatchObject({ category: "unconfirmed_result" });
  });
  it("confirms an idempotent retry only with explicit absence and acknowledgement", async () => {
    const s = simulate([missing, missing, () => Response.json({ result: "not found" }), missing, missing]);
    await destroyVerifiedCloudinaryAsset(config, identity, s.transport);
    expect(s.calls).toHaveLength(5);
  });
  it("does not mark an accepted deletion complete while still visible", async () => {
    const s = simulate([match, match, accepted, match, missing]);
    await expect(destroyVerifiedCloudinaryAsset(config, identity, s.transport)).rejects.toMatchObject({ category: "absence_not_confirmed" });
  });
  it("does not retry or switch endpoints after transport failure", async () => {
    const s = simulate([match, match, () => { throw new Error("private transport text"); }]);
    await expect(destroyVerifiedCloudinaryAsset(config, identity, s.transport)).rejects.toMatchObject({ category: "transport" });
    expect(s.calls).toHaveLength(3);
  });
  it("rejects malformed provider JSON", async () => {
    const s = simulate([match, match, () => new Response("not JSON")]);
    await expect(destroyVerifiedCloudinaryAsset(config, identity, s.transport)).rejects.toMatchObject({ category: "invalid_response" });
  });
});
