import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";
import {
  abortedRun,
  allComplete,
  buildDogfoodRecord,
  explainRun,
  summariseRun,
} from "../../src/roadmap/dogfoodRecord.ts";
import { EngineeringRuntime } from "../../src/runtime/EngineeringRuntime.ts";
import { CommandVerifier } from "../../src/verify/Verifier.ts";
import { FakeWorkerExecutor } from "../../src/workers/FakeWorkerExecutor.ts";
import { makeFixtureRepo } from "../fixtures/make-fixture.ts";

const exec = promisify(execFile);
const SCRIPT = join(import.meta.dirname, "..", "..", "scripts", "dogfood-real-mission.ts");

describe("dogfood real mission record", () => {
  it("summarises an /engineer run", async () => {
    const fixture = await makeFixtureRepo();
    const worker = new FakeWorkerExecutor({
      implementer: async (req) => {
        await writeFile(join(req.cwd, "src", "add.js"), "export function add(a, b) {\n  return a + b;\n}\n");
        return { status: "completed", summary: "implemented" };
      },
      reviewer: () => ({ status: "completed", summary: "clean", details: { findings: [] } }),
    });
    const rt = await EngineeringRuntime.open({ cwd: fixture.root, worker, verifier: new CommandVerifier() });
    try {
      const report = await rt.engineer("implement add");
      const summary = summariseRun(rt.ledger, report, {
        goal: "g",
        wallMs: 5,
        candidateSha: "abc",
        fallbackModel: "p/m",
      });
      assert.equal(summary.status, "COMPLETE", explainRun(report));
      assert.equal(summary.missionId, report.work_item.id);
      assert.ok(summary.calls >= 2, "implementer and reviewer");
      assert.equal(summary.candidateSha, "abc");
      assert.ok(summary.model);
      const failed = { ...report, outcome: "failed" as const, review_summary: "wrong" };
      assert.equal(summariseRun(rt.ledger, failed, { goal: "g", wallMs: 5, candidateSha: null }).status, "FAILED");
      assert.match(explainRun(failed), /ended failed[\s\S]*review: wrong/);
    } finally {
      await rt.close();
      await fixture.cleanup();
    }
  });

  it("builds the dogfood_mission document and judges completion", () => {
    const base = {
      goal: "g",
      missionId: "m",
      candidateSha: null,
      wallMs: 1,
      calls: 1,
      inputTokens: 1,
      outputTokens: 1,
      model: "x",
    };
    const ranAt = new Date("2026-10-15T03:00:00Z");
    const ok = buildDogfoodRecord(
      "deadbeef",
      [
        { ...base, status: "COMPLETE" },
        { ...base, status: "COMPLETE" },
      ],
      ranAt,
    );
    assert.equal(ok.kind, "dogfood_mission");
    assert.equal(ok.sha, "deadbeef");
    assert.equal(ok.ranAt, "2026-10-15T03:00:00.000Z");
    assert.ok(allComplete(ok));
    assert.ok(
      !allComplete(
        buildDogfoodRecord(
          "s",
          [
            { ...base, status: "COMPLETE" },
            { ...base, status: "BLOCKED" },
          ],
          ranAt,
        ),
      ),
    );
    assert.ok(!allComplete(buildDogfoodRecord("s", [], ranAt)));
    const cutShort = [{ ...base, status: "COMPLETE" }, abortedRun("g2", 5, "x")];
    assert.ok(!allComplete(buildDogfoodRecord("s", cutShort, ranAt)), "a pass followed by a timeout is not a pass");
  });

  it("refuses to run without the gateway env (exit 2, names the missing variables)", async () => {
    const env = { ...process.env };
    for (const k of ["PI_DOGFOOD_GATEWAY_BASE_URL", "PI_DOGFOOD_GATEWAY_API_KEY", "PI_DOGFOOD_MODEL"]) delete env[k];
    await assert.rejects(
      exec("node", [SCRIPT, "--out", join(tmpdir(), "never-written.json")], { env }),
      (err: { code?: number; stderr?: string }) => {
        assert.equal(err.code, 2);
        assert.match(err.stderr ?? "", /PI_DOGFOOD_GATEWAY_BASE_URL, PI_DOGFOOD_GATEWAY_API_KEY, PI_DOGFOOD_MODEL/);
        return true;
      },
    );
  });

  it("writes nothing to --out on exit 2 and reports --out / --timeout-ms validation errors", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dogfood-args-"));
    try {
      const out = join(dir, "never.json");
      const gateway = {
        ...process.env,
        PI_DOGFOOD_GATEWAY_BASE_URL: "http://127.0.0.1:1/v1",
        PI_DOGFOOD_GATEWAY_API_KEY: "k",
        PI_DOGFOOD_MODEL: "p/m",
      };
      const env = { ...process.env };
      for (const k of ["PI_DOGFOOD_GATEWAY_BASE_URL", "PI_DOGFOOD_GATEWAY_API_KEY", "PI_DOGFOOD_MODEL"]) delete env[k];
      await assert.rejects(exec("node", [SCRIPT, "--out", out], { env }), (e: { code?: number }) => e.code === 2);
      await assert.rejects(exec("node", [SCRIPT], { env: gateway }), (e: { code?: number; stderr?: string }) => {
        assert.equal(e.code, 2);
        assert.match(e.stderr ?? "", /usage: .*--out/);
        return true;
      });
      await assert.rejects(
        exec("node", [SCRIPT, "--out", out, "--timeout-ms", "soon"], { env: gateway }),
        (e: { code?: number; stderr?: string }) => {
          assert.equal(e.code, 2);
          assert.match(e.stderr ?? "", /--timeout-ms must be a positive number/);
          return true;
        },
      );
      await assert.rejects(stat(out), { code: "ENOENT" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("gateway routing", () => {
  it("rejects a different origin before probing and never prints the key", async () => {
    await assert.rejects(
      exec(process.execPath, [SCRIPT, "--probe-only"], {
        env: {
          ...process.env,
          PI_DOGFOOD_GATEWAY_BASE_URL: "https://wrong.invalid/v1",
          PI_DOGFOOD_GATEWAY_API_KEY: "private-marker",
          PI_DOGFOOD_MODEL: "qwen4",
        },
      }),
      (e: { code?: number; stderr?: string }) => {
        assert.equal(e.code, 2);
        assert.match(e.stderr ?? "", /approved gateway/);
        assert.doesNotMatch(e.stderr ?? "", /private-marker/);
        return true;
      },
    );
  });
});
