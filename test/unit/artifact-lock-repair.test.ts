import assert from "node:assert";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
/**
 * Tests for artifact lock-domain repair tool.
 */
import { afterEach, beforeEach, describe, it } from "node:test";
import { type LockDomainRecord, repairLock, serializeLockDomainRecord } from "../../src/artifacts/lockDomain.ts";
import { runArtifactsRepair } from "../../src/cli/artifacts.ts";

describe("artifact lock-domain repair", () => {
  let tempDir: string;
  let lockDir: string;
  let testToken: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "artifact-repair-test-"));
    lockDir = join(tempDir, ".artifact-locks");
    await mkdir(lockDir, { recursive: true, mode: 0o700 });
    testToken = randomUUID();
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("repairs lock record when token attestation succeeds", async () => {
    // Create a valid lock-domain record with a known token
    const originalRecord: LockDomainRecord = {
      version: 1,
      token: testToken,
      device: BigInt(12345),
      inode: BigInt(67890),
    };

    const recordPath = join(lockDir, ".artifact-lock-domain.json");
    await writeFile(recordPath, serializeLockDomainRecord(originalRecord), "utf8");

    // Repair should succeed
    const repaired = await repairLock(lockDir, true, testToken);

    assert.strictEqual(repaired.token, testToken);
    assert.strictEqual(repaired.version, 1);
    // Device and inode should be updated to current values
    assert.ok(repaired.device > BigInt(0));
    assert.ok(repaired.inode > BigInt(0));
  });

  it("refuses to repair when token attestation fails", async () => {
    // Create a record with one token
    const recordToken = randomUUID();
    const differentToken = randomUUID();

    const record: LockDomainRecord = {
      version: 1,
      token: recordToken,
      device: BigInt(12345),
      inode: BigInt(67890),
    };

    const recordPath = join(lockDir, ".artifact-lock-domain.json");
    await writeFile(recordPath, serializeLockDomainRecord(record), "utf8");

    // Repair should fail because tokens don't match
    await assert.rejects(async () => repairLock(lockDir, true, differentToken), /Token attestation failed/);
  });

  it("requires confirm flag to be true", async () => {
    const record: LockDomainRecord = {
      version: 1,
      token: testToken,
      device: BigInt(12345),
      inode: BigInt(67890),
    };

    const recordPath = join(lockDir, ".artifact-lock-domain.json");
    await writeFile(recordPath, serializeLockDomainRecord(record), "utf8");

    // Repair should fail without confirm
    await assert.rejects(async () => repairLock(lockDir, false, testToken), /requires confirm=true/);
  });

  it("fails when no existing record to repair", async () => {
    // No record exists
    await assert.rejects(async () => repairLock(lockDir, true, testToken), /No existing lock-domain record/);
  });

  it("CLI runArtifactsRepair succeeds with valid options", async () => {
    const record: LockDomainRecord = {
      version: 1,
      token: testToken,
      device: BigInt(12345),
      inode: BigInt(67890),
    };

    const recordPath = join(lockDir, ".artifact-lock-domain.json");
    await writeFile(recordPath, serializeLockDomainRecord(record), "utf8");

    const result = await runArtifactsRepair({
      lockDir,
      token: testToken,
      confirm: true,
    });

    assert.ok(result.includes("repaired successfully"));
    assert.ok(result.includes(testToken));
  });

  it("CLI runArtifactsRepair fails without --confirm", async () => {
    const record: LockDomainRecord = {
      version: 1,
      token: testToken,
      device: BigInt(12345),
      inode: BigInt(67890),
    };

    const recordPath = join(lockDir, ".artifact-lock-domain.json");
    await writeFile(recordPath, serializeLockDomainRecord(record), "utf8");

    await assert.rejects(
      async () =>
        runArtifactsRepair({
          lockDir,
          token: testToken,
          confirm: false,
        }),
      /--confirm is required/,
    );
  });

  it("CLI runArtifactsRepair fails with missing lockDir", async () => {
    await assert.rejects(
      async () =>
        runArtifactsRepair({
          lockDir: "",
          token: testToken,
          confirm: true,
        }),
      /--lock-dir is required/,
    );
  });

  it("CLI runArtifactsRepair fails with missing token", async () => {
    await assert.rejects(
      async () =>
        runArtifactsRepair({
          lockDir,
          token: "",
          confirm: true,
        }),
      /--token is required/,
    );
  });
});
