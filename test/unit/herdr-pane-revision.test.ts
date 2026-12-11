import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  REPORT_DELAYS_MS,
  reportBuildRevision,
  scheduleBuildRevisionReports,
} from "../../src/runtime/herdr/paneRevision.ts";
import { fullRevision, runtimeLabel } from "../../src/update/reporting.ts";

const REV = "0123456789abcdef0123456789abcdef01234567";

async function withServer<T>(answer: boolean, fn: (socketPath: string, lines: string[]) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "pe-herdr-rev-"));
  const socketPath = join(dir, "s.sock");
  const lines: string[] = [];
  const conns = new Set<net.Socket>();
  const server = net.createServer((c) => {
    conns.add(c);
    let buf = "";
    c.on("data", (d) => {
      buf += d.toString();
      if (buf.includes("\n")) {
        lines.push(buf.split("\n")[0] ?? "");
        if (answer) c.write('{"id":"x","result":{}}\n');
      }
    });
    c.on("error", () => {});
  });
  await new Promise<void>((r) => server.listen(socketPath, r));
  try {
    return await fn(socketPath, lines);
  } finally {
    for (const c of conns) c.destroy();
    await new Promise((r) => server.close(r));
    rmSync(dir, { recursive: true, force: true });
  }
}

test("reports pane.report_metadata with pi_eng_rev", async () => {
  await withServer(true, async (sock, lines) => {
    const ok = await reportBuildRevision(REV, { env: { HERDR_PANE_ID: "p_1", HERDR_SOCKET_PATH: sock } });
    assert.equal(ok, true);
    assert.equal(lines.length, 1);
    const req = JSON.parse(lines[0] as string);
    assert.equal(req.method, "pane.report_metadata");
    assert.deepEqual(req.params, { pane_id: "p_1", source: "pi-engineering", tokens: { pi_eng_rev: REV } });
    assert.equal(typeof req.id, "string");
  });
});

test("no pane id, disabled, or no revision: nothing is sent", async () => {
  await withServer(true, async (sock, lines) => {
    assert.equal(await reportBuildRevision(REV, { env: { HERDR_SOCKET_PATH: sock } }), false);
    assert.equal(
      await reportBuildRevision(REV, { env: { HERDR_PANE_ID: "p", HERDR_SOCKET_PATH: sock, HERDR_DISABLED: "1" } }),
      false,
    );
    assert.equal(await reportBuildRevision(null, { env: { HERDR_PANE_ID: "p", HERDR_SOCKET_PATH: sock } }), false);
    assert.equal(lines.length, 0);
  });
});

test("socket absent or path unset resolves quietly", async () => {
  const missing = join(tmpdir(), "pe-herdr-rev-missing", "nope.sock");
  assert.equal(await reportBuildRevision(REV, { env: { HERDR_PANE_ID: "p", HERDR_SOCKET_PATH: missing } }), false);
  assert.equal(await reportBuildRevision(REV, { env: { HERDR_PANE_ID: "p" } }), false);
});

test("a server that never answers times out quietly", async () => {
  await withServer(false, async (sock, lines) => {
    const t0 = Date.now();
    const ok = await reportBuildRevision(REV, {
      env: { HERDR_PANE_ID: "p", HERDR_SOCKET_PATH: sock },
      timeoutMs: 150,
    });
    assert.equal(ok, false);
    assert.equal(lines.length, 1);
    assert.ok(Date.now() - t0 < 1500);
  });
});

test("the reported revision is the one the status label shows", () => {
  const runtime = { version: "0.2.0", commit: REV };
  const rev = fullRevision(runtime);
  assert.equal(rev, REV);
  assert.equal(runtimeLabel(runtime), `0.2.0-${(rev as string).slice(0, 12)}`);
  assert.equal(fullRevision({ version: "0.2.0", commit: null }), null);
  assert.equal(fullRevision({ version: "0.2.0", commit: "abc123" }), null);
});

test("the revision is sent at start and re-sent later, because herdr can drop an early report", async () => {
  assert.equal(REPORT_DELAYS_MS[0], 0);
  assert.ok(
    REPORT_DELAYS_MS.length >= 2 && REPORT_DELAYS_MS.every((d, i) => i === 0 || d > (REPORT_DELAYS_MS[i - 1] ?? 0)),
  );
  await withServer(true, async (sock, lines) => {
    scheduleBuildRevisionReports(REV, {
      env: { HERDR_PANE_ID: "p_1", HERDR_SOCKET_PATH: sock },
      delaysMs: [0, 60, 120],
    });
    const deadline = Date.now() + 2000;
    while (lines.length < 3 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    assert.equal(lines.length, 3);
    for (const l of lines) assert.equal(JSON.parse(l).params.tokens.pi_eng_rev, REV);
  });
});

test("no revision schedules nothing", async () => {
  await withServer(true, async (sock, lines) => {
    scheduleBuildRevisionReports(null, { env: { HERDR_PANE_ID: "p_1", HERDR_SOCKET_PATH: sock }, delaysMs: [0, 30] });
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(lines.length, 0);
  });
});
