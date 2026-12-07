import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  isDisposableFixture,
  isDisposablePublicId,
} from "./cloudinary-fixtures.ts";

const directory = process.env.ATENDEIA_TEST_EVIDENCE_DIR;
if (!directory) throw new Error("Missing test evidence directory");
const path = resolve(directory);
mkdirSync(path, { recursive: true });

function read(name) {
  try {
    return JSON.parse(readFileSync(resolve(path, name), "utf8"));
  } catch {
    return null;
  }
}

function snapshotByTable(rows) {
  if (!Array.isArray(rows)) return null;
  const tables = new Map();
  for (const row of rows) {
    if (
      typeof row?.table !== "string" ||
      !row.table ||
      tables.has(row.table) ||
      !Number.isSafeInteger(row.count) ||
      row.count < 0 ||
      typeof row.digest !== "string" ||
      !/^[a-f0-9]{32}$/u.test(row.digest)
    )
      return null;
    tables.set(row.table, row);
  }
  const required = [
    "_prisma_migrations",
    "Tenant",
    "User",
    "AuditLog",
    "Product",
    "MediaAsset",
    "MediaCleanupTask",
  ];
  return required.every((table) => tables.has(table)) ? tables : null;
}

function disposableEvidence(manifest) {
  if (
    !Array.isArray(manifest?.fixtures) ||
    !Array.isArray(manifest.attemptedPublicIds) ||
    !Array.isArray(manifest.remaining)
  )
    return null;

  const { runId } = manifest;
  const validId = (id) => isDisposablePublicId(id, runId);
  const attempted = new Set(manifest.attemptedPublicIds.filter(validId));
  const remaining = new Set(manifest.remaining.filter(validId));
  const fixtures = new Map();
  for (const fixture of manifest.fixtures) {
    const publicId = fixture?.publicId;
    if (
      attempted.has(publicId) &&
      isDisposableFixture(fixture, publicId, runId)
    ) {
      fixtures.set(publicId, fixture);
    }
  }
  const created = [...fixtures.values()].filter(
    (fixture) => fixture.creationConfirmed === true,
  );
  const removed = created.filter(
    (fixture) => fixture.removalConfirmed === true,
  );
  const confirmedRemoved = new Set(removed.map((fixture) => fixture.publicId));
  for (const id of attempted) {
    if (!confirmedRemoved.has(id)) remaining.add(id);
  }

  return {
    created: created.length,
    removed: removed.length,
    remaining: [...remaining],
    complete:
      manifest.attemptedPublicIds.length === 2 &&
      attempted.size === 2 &&
      manifest.fixtures.length === 2 &&
      removed.length === 2 &&
      manifest.remaining.length === 0 &&
      new Set(removed.map((fixture) => fixture.assetId)).size === 2 &&
      new Set(removed.map((fixture) => fixture.tenantId)).size === 2 &&
      new Set(removed.map((fixture) => fixture.publicId.split("/").at(-1)))
        .size === 2,
  };
}

const report = read("vitest.json");
const before = snapshotByTable(read("before.json"));
const after = snapshotByTable(read("after.json"));
const evidence = disposableEvidence(read("cloudinary-manifest.json"));
const preserved =
  before && after
    ? before.size === after.size &&
      [...before].every(([table, row]) => {
        const later = after.get(table);
        return later?.count === row.count && later.digest === row.digest;
      })
    : null;
const outcome = process.env.ATENDEIA_CI_TEST_OUTCOME ?? "unknown";
const passed = Number.isSafeInteger(report?.numPassedTests)
  ? report.numPassedTests
  : 0;
const failed = Number.isSafeInteger(report?.numFailedTests)
  ? report.numFailedTests
  : 0;
const suite =
  Array.isArray(report?.testResults) && report.testResults.length === 1
    ? report.testResults[0]
    : null;
const expectedTestPassed =
  report?.success === true &&
  passed === 1 &&
  failed === 0 &&
  /(?:^|[\\/])cloudinary-live\.postgresql\.integration\.test\.ts$/u.test(
    suite?.name ?? "",
  ) &&
  suite.status === "passed" &&
  Array.isArray(suite.assertionResults) &&
  suite.assertionResults.length === 1 &&
  suite.assertionResults[0]?.status === "passed";

const summary = {
  scope: "Cloudinary real only; isolated Neon branch br-red-term-aft504d9",
  status:
    outcome === "success" &&
    expectedTestPassed &&
    preserved === true &&
    evidence?.complete
      ? "passed"
      : report
        ? "failed_or_incomplete"
        : "not_executed",
  testsPassed: passed,
  testsFailed: failed,
  originalDataPreserved: preserved,
  tablesCompared: before && after ? before.size : null,
  disposableAssetsConfirmed: evidence?.created ?? null,
  disposableAssetsRemoved: evidence?.removed ?? null,
  disposableAssetsRemaining: evidence?.remaining.length ?? null,
  remainingDisposablePublicIds: evidence?.remaining ?? [],
};
// Never publish provider responses, test failure payloads, credentials or database snapshots.
writeFileSync(
  resolve(path, "safe-summary.json"),
  JSON.stringify(summary, null, 2) + "\n",
);
console.log(JSON.stringify(summary));
if (outcome === "success" && summary.status !== "passed") process.exitCode = 1;
