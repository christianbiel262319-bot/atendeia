import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  CLOUDINARY_FIXTURE_FOLDER,
  assertCloudinaryCredentials,
  assertDisposableOwnership,
  assertIsolatedNeonTarget,
  disposablePublicId,
  disposableTag,
  verifyCloudinaryReadIsolation,
} from "../scripts/test-support/cloudinary-fixtures.js";

const tenantId = "11111111-1111-4111-8111-111111111111";
const runId = "22222222-2222-4222-8222-222222222222";
const publicId = disposablePublicId(tenantId, runId, "shared");
const fixture = {
  tenantId,
  runId,
  publicId,
  assetId: "receipt-asset",
  assetFolder: CLOUDINARY_FIXTURE_FOLDER,
  tag: disposableTag(runId),
};
const manifest = new Map([[publicId, fixture]]);
const remote = {
  public_id: publicId,
  asset_id: fixture.assetId,
  asset_folder: CLOUDINARY_FIXTURE_FOLDER,
  resource_type: "image",
  type: "upload",
  tags: [fixture.tag],
};

describe("live Cloudinary fixture ownership", () => {
  it("allows an image confirmed by this run's receipt, folder and tag", () => {
    expect(
      assertDisposableOwnership(publicId, runId, manifest, remote),
    ).toEqual(fixture);
  });

  it("requires the public ID to be present in this run's manifest", () => {
    expect(() =>
      assertDisposableOwnership(publicId, runId, new Map(), remote),
    ).toThrow();
    expect(() =>
      assertDisposableOwnership(
        "atendeia/customer/existing",
        runId,
        manifest,
        remote,
      ),
    ).toThrow();
    expect(() =>
      assertDisposableOwnership(publicId, tenantId, manifest, remote),
    ).toThrow();
    expect(() =>
      assertDisposableOwnership(
        publicId,
        runId,
        new Map([[publicId, { ...fixture, publicId: "different" }]]),
        remote,
      ),
    ).toThrow();
  });

  it.each([
    ["missing image", null],
    ["different public ID", { ...remote, public_id: "unrelated" }],
    ["replacement asset", { ...remote, asset_id: "unrelated-asset" }],
    ["missing asset ID", { ...remote, asset_id: undefined }],
    ["different folder", { ...remote, asset_folder: "another-folder" }],
    ["missing folder", { ...remote, asset_folder: undefined }],
    ["different tag", { ...remote, tags: ["another-run"] }],
    ["missing tag", { ...remote, tags: undefined }],
    ["malformed tags", { ...remote, tags: fixture.tag }],
    ["different resource type", { ...remote, resource_type: "raw" }],
    ["different delivery type", { ...remote, type: "private" }],
  ])("rejects %s before deletion", (_label, result) => {
    expect(() =>
      assertDisposableOwnership(publicId, runId, manifest, result),
    ).toThrow();
  });

  it("rejects path injection before creating an upload", () => {
    expect(() => disposablePublicId("../existing", runId, "shared")).toThrow();
    expect(() =>
      disposablePublicId(tenantId, "../existing", "shared"),
    ).toThrow();
  });
});

describe("live Cloudinary preflight", () => {
  it("requires the independently supplied fingerprint and the approved product environment", () => {
    const cloud = "oycy40sg";
    const credentials = {
      cloud,
      key: "123456789",
      secret: "arbitrary-test-value",
    };
    const fingerprint = createHash("sha256")
      .update(credentials.key)
      .digest("hex");
    expect(
      assertCloudinaryCredentials(credentials, cloud, fingerprint),
    ).toEqual(credentials);
    expect(() =>
      assertCloudinaryCredentials(credentials, cloud, undefined),
    ).toThrow();
    expect(() =>
      assertCloudinaryCredentials(
        { ...credentials, key: "987654321" },
        cloud,
        fingerprint,
      ),
    ).toThrow();
    expect(() =>
      assertCloudinaryCredentials(
        { ...credentials, cloud: "wrong" },
        "wrong",
        fingerprint,
      ),
    ).toThrow();
    expect(() =>
      assertCloudinaryCredentials(
        { ...credentials, secret: "" },
        cloud,
        fingerprint,
      ),
    ).toThrow();
  });

  it("requires the dedicated Neon endpoint, database and transport", () => {
    const database =
      "postgresql://fixture:fixture@ep-aged-sea-afmt0kin.c-2.us-west-2.aws.neon.tech/atendeia_homologacao?sslmode=require";
    const runtime = {
      acceptanceUrl: database,
      proxy: "true",
      branch: "br-red-term-aft504d9",
      nodeEnv: "test",
      stage: "homologation",
    };
    expect(assertIsolatedNeonTarget(database, runtime)).toBe(
      "atendeia_homologacao",
    );
    for (const target of [
      database.replace("ep-aged-sea-afmt0kin", "other-endpoint"),
      database.replace("/atendeia_homologacao", "/atendeia_principal"),
      database.replace("postgresql:", "https:"),
      database.replace(".tech/", ".tech:1234/"),
      database + "&options=endpoint%3Dother",
      database + "&schema=alternate",
      database + "&sslmode=require",
    ]) {
      expect(() =>
        assertIsolatedNeonTarget(target, { ...runtime, acceptanceUrl: target }),
      ).toThrow();
    }
    expect(() =>
      assertIsolatedNeonTarget(database, {
        ...runtime,
        acceptanceUrl: undefined,
      }),
    ).toThrow();
    expect(() =>
      assertIsolatedNeonTarget(database, { ...runtime, branch: "other" }),
    ).toThrow();
    expect(() =>
      assertIsolatedNeonTarget(database, { ...runtime, stage: "production" }),
    ).toThrow();
  });

  function isolatedRead(path: string, params: Record<string, string>) {
    if (path === "/resources/by_asset_folder")
      return Response.json({ resources: [] });
    if (params.expression === 'asset_folder="Samples"')
      return new Response(null, { status: 403 });
    return Response.json({ total_count: 0, resources: [] });
  }

  it("checks the empty authorized folder and the known external search controls", async () => {
    const get = vi.fn((path: string, params: Record<string, string>) =>
      Promise.resolve(isolatedRead(path, params)),
    );
    await expect(
      verifyCloudinaryReadIsolation(get, "Samples"),
    ).resolves.toBeUndefined();
    expect(get.mock.calls).toEqual([
      [
        "/resources/by_asset_folder",
        { asset_folder: CLOUDINARY_FIXTURE_FOLDER, max_results: "1" },
      ],
      ...[
        `asset_folder="${CLOUDINARY_FIXTURE_FOLDER}"`,
        'asset_folder="atendeia"',
        "asset_folder:atendeia/*",
        'asset_folder="Samples"',
        "asset_folder:Samples/*",
      ].map((expression) => [
        "/resources/search",
        { expression, max_results: "1" },
      ]),
    ]);
  });

  it.each([
    [
      "nonempty folder",
      Response.json({ resources: [{}] }),
      "/resources/by_asset_folder",
    ],
    [
      "denied folder",
      new Response(null, { status: 403 }),
      "/resources/by_asset_folder",
    ],
    [
      "pagination",
      Response.json({ resources: [], next_cursor: "more" }),
      "/resources/by_asset_folder",
    ],
    ["malformed counts", Response.json({ resources: [] }), "/resources/search"],
    [
      "visible external assets",
      Response.json({ resources: [{}], total_count: 1 }),
      'asset_folder="atendeia"',
    ],
    [
      "inconclusive authentication",
      new Response(null, { status: 401 }),
      "asset_folder:atendeia/*",
    ],
    [
      "unavailable endpoint",
      new Response(null, { status: 404 }),
      'asset_folder="Samples"',
    ],
  ])("rejects %s", async (_label, bad, match) => {
    const get = (path: string, params: Record<string, string>) =>
      Promise.resolve(
        [path, params.expression].includes(match)
          ? bad
          : isolatedRead(path, params),
      );
    await expect(
      verifyCloudinaryReadIsolation(get, "Samples"),
    ).rejects.toThrow();
  });

  it("rejects an unverified sample folder before making any requests", async () => {
    const get = vi.fn();
    await expect(
      verifyCloudinaryReadIsolation(get, "Samples/*"),
    ).rejects.toThrow();
    expect(get).not.toHaveBeenCalled();
  });
});

describe("Cloudinary CI evidence", () => {
  const summaryScript = fileURLToPath(
    new URL(
      "../scripts/test-support/cloudinary-ci-summary.mjs",
      import.meta.url,
    ),
  );
  const secondTenant = "33333333-3333-4333-8333-333333333333";
  const secondPublicId = disposablePublicId(secondTenant, runId, "isolated");
  const fixtures = [
    { ...fixture, creationConfirmed: true, removalConfirmed: true },
    {
      ...fixture,
      tenantId: secondTenant,
      publicId: secondPublicId,
      assetId: "second-asset",
      creationConfirmed: true,
      removalConfirmed: true,
    },
  ];
  const complete = {
    runId,
    attemptedPublicIds: [publicId, secondPublicId],
    fixtures,
    remaining: [],
  };
  const report = {
    success: true,
    numPassedTests: 1,
    numFailedTests: 0,
    testResults: [
      {
        name: "tests/cloudinary-live.postgresql.integration.test.ts",
        status: "passed",
        assertionResults: [{ status: "passed" }],
      },
    ],
  };
  const snapshot = [
    "_prisma_migrations",
    "Tenant",
    "User",
    "AuditLog",
    "Product",
    "MediaAsset",
    "MediaCleanupTask",
  ].map((table) => ({ table, count: 0, digest: "a".repeat(32) }));

  function summarize(
    inputs: { evidence?: unknown; after?: unknown; vitest?: unknown },
    outcome = "success",
  ) {
    const path = mkdtempSync(join(tmpdir(), "atendeia-cloudinary-summary-"));
    try {
      for (const [file, value] of [
        ["before.json", snapshot],
        ["after.json", inputs.after !== undefined ? inputs.after : snapshot],
        ["vitest.json", inputs.vitest !== undefined ? inputs.vitest : report],
        ["cloudinary-manifest.json", inputs.evidence],
      ]) {
        if (value !== undefined)
          writeFileSync(join(path, String(file)), JSON.stringify(value));
      }
      const result = spawnSync(process.execPath, [summaryScript], {
        env: {
          ATENDEIA_TEST_EVIDENCE_DIR: path,
          ATENDEIA_CI_TEST_OUTCOME: outcome,
        },
        encoding: "utf8",
      });
      const json = readFileSync(join(path, "safe-summary.json"), "utf8");
      return {
        exitCode: result.status,
        json,
        summary: JSON.parse(json) as Record<string, unknown>,
      };
    } finally {
      rmSync(path, { recursive: true, force: true });
    }
  }

  it("requires two distinct creations and removals with preserved database snapshots", () => {
    expect(summarize({ evidence: complete })).toMatchObject({
      exitCode: 0,
      summary: {
        status: "passed",
        originalDataPreserved: true,
        disposableAssetsConfirmed: 2,
        disposableAssetsRemoved: 2,
        disposableAssetsRemaining: 0,
      },
    });
  });

  it.each([
    ["missing manifest", undefined],
    ["one receipt", { ...complete, fixtures: fixtures.slice(0, 1) }],
    [
      "repeated asset ID",
      {
        ...complete,
        fixtures: [fixtures[0], { ...fixtures[1], assetId: fixture.assetId }],
      },
    ],
    [
      "no creation proof",
      {
        ...complete,
        fixtures: [fixtures[0], { ...fixtures[1], creationConfirmed: false }],
      },
    ],
    [
      "no deletion proof",
      {
        ...complete,
        fixtures: [fixtures[0], { ...fixtures[1], removalConfirmed: false }],
      },
    ],
    [
      "unverified folder",
      {
        ...complete,
        fixtures: [fixtures[0], { ...fixtures[1], assetFolder: "unrelated" }],
      },
    ],
    [
      "unexpected remaining ID",
      { ...complete, remaining: ["outside-manifest"] },
    ],
    ["missing remaining list", { ...complete, remaining: null }],
  ])("fails a reported success with %s", (_label, evidence) => {
    const result = summarize({ evidence });
    expect(result).toMatchObject({
      exitCode: 1,
      summary: { status: "failed_or_incomplete" },
    });
    expect(result.json).not.toContain("outside-manifest");
  });

  it("reports only the verified namespace for outstanding upload attempts", () => {
    const result = summarize(
      {
        evidence: {
          ...complete,
          fixtures: [fixtures[0]],
          remaining: [secondPublicId, "external-asset-do-not-print"],
        },
      },
      "failure",
    );
    expect(result.summary).toMatchObject({
      status: "failed_or_incomplete",
      disposableAssetsConfirmed: 1,
      disposableAssetsRemoved: 1,
      remainingDisposablePublicIds: [secondPublicId],
    });
    expect(result.json).not.toContain("external-asset-do-not-print");
  });

  it("rejects missing or changed table snapshots and unrelated test results", () => {
    for (const after of [
      [],
      null,
      [...snapshot, snapshot[0]],
      snapshot.slice(0, -1),
      snapshot.map((row) => ({ ...row, count: 1 })),
    ]) {
      expect(summarize({ evidence: complete, after })).toMatchObject({
        exitCode: 1,
      });
    }
    expect(
      summarize({
        evidence: complete,
        vitest: {
          ...report,
          testResults: [{ ...report.testResults[0], name: "another.test.ts" }],
        },
      }),
    ).toMatchObject({ exitCode: 1 });
  });
});
