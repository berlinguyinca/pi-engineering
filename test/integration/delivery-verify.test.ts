/**
 * Delivery gate, end to end with real dependencies: a real HTTP server, real
 * headless Chromium (Playwright), real `sh`/`grep` for the stub scan, and the
 * registered hooks driven in the order pi fires them.
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { registerDeliveryGate } from "../../src/delivery/register.ts";
import { formatStubReport, scanStubs } from "../../src/delivery/stubScan.ts";
import { verifyDeploy } from "../../src/delivery/verifyDeploy.ts";
import { formatWebReport, verifyWeb } from "../../src/delivery/verifyWeb.ts";

const PAGE = (title: string, body: string) =>
  `<!doctype html><html><head><title>${title}</title></head><body>${body}</body></html>`;

/** A site shaped like the broken specdenoise deploy: nav links to pages that 404, a script error. */
function brokenSite(): Server {
  return createServer((req, res) => {
    const path = req.url ?? "/";
    if (path === "/") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(
        PAGE(
          "Broken",
          `<nav><a href="/compare">Compare</a> <a href="/docs">Docs</a></nav><p>${"Denoise your spectra here. ".repeat(4)}</p><script>undefinedFunction()</script>`,
        ),
      );
    } else if (path === "/docs") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(PAGE("Docs", `<p>${"API documentation for the service. ".repeat(4)}</p>`));
    } else if (path === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"status":"ok","version":"1.3.1-stub"}');
    } else {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found");
    }
  });
}

/** The reference it should match: same nav, every page works. */
function referenceSite(): Server {
  return createServer((req, res) => {
    const path = req.url ?? "/";
    const pages: Record<string, string> = {
      "/": `<nav><a href="/compare">Compare</a> <a href="/batch">Batch</a></nav><p>${"Reference denoiser home page. ".repeat(4)}</p>`,
      "/compare": `<p>${"Side by side comparison of engines. ".repeat(4)}</p>`,
      "/batch": `<p>${"Batch processing of many spectra. ".repeat(4)}</p>`,
    };
    const body = pages[path];
    res.writeHead(body ? 200 : 404, { "content-type": "text/html" });
    res.end(body ? PAGE("Ref", body) : "nf");
  });
}

async function listen(s: Server): Promise<string> {
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}

let broken: Server;
let reference: Server;
let brokenUrl = "";
let referenceUrl = "";
let work = "";

before(async () => {
  broken = brokenSite();
  reference = referenceSite();
  brokenUrl = await listen(broken);
  referenceUrl = await listen(reference);
  work = await mkdtemp(join(tmpdir(), "pe-delivery-"));
});

after(async () => {
  broken.close();
  reference.close();
  await rm(work, { recursive: true, force: true });
});

describe("verify_web (real Chromium)", () => {
  it("finds the 404 page, the script error and the routes the reference has, and saves screenshots", async () => {
    const r = await verifyWeb({
      url: `${brokenUrl}/`,
      reference: `${referenceUrl}/`,
      routes: ["/batch"],
      outDir: join(work, "web"),
    });
    assert.equal(r.error, undefined, r.error);
    assert.equal(r.ok, false);
    const text = r.defects.join("\n");
    assert.match(text, /\/compare: status 404/);
    assert.match(text, /\/batch: status 404/);
    assert.match(text, /console error/);
    assert.match(text, /route \/compare works on the reference but not here/);
    const home = r.pages.find((p) => p.url === `${brokenUrl}/`);
    assert.ok(home?.shots.desktop && home.shots.phone);
    assert.ok((await stat(home.shots.desktop)).size > 1000);
    assert.ok(JSON.parse(await readFile(join(work, "web", "report.json"), "utf8")).defects.length > 0);
    const out = formatWebReport(r);
    assert.match(out, /^verify_web FAIL/);
    assert.ok(out.includes(home.shots.desktop), "exact screenshot path listed");
    assert.match(out, /reference: \S+\.desktop\.png/);
  });

  it("passes a healthy site", async () => {
    const r = await verifyWeb({ url: `${referenceUrl}/`, outDir: join(work, "web-ok") });
    assert.equal(r.ok, true, r.defects.join("; "));
    assert.equal(r.pages.length, 3);
  });
});

describe("verify_deploy (real HTTP)", () => {
  it("fails a plain-HTTP service that describes itself as a stub and lacks routes", async () => {
    const r = await verifyDeploy({ url: brokenUrl, routes: ["/compare"], expectCommit: "abcdef1234" });
    const byName = Object.fromEntries(r.checks.map((c) => [c.name, c]));
    assert.equal(r.ok, false);
    assert.equal(byName.dns?.ok, true);
    assert.equal(byName.tls?.ok, false);
    assert.equal(byName["GET /healthz"]?.ok, true);
    assert.equal(byName["GET /compare"]?.ok, false);
    assert.equal(byName["no-stub"]?.ok, false);
    assert.equal(byName.commit?.ok, false);
  });
});

describe("verify_stubs (real sh + grep)", () => {
  it("flags self-described stand-ins in shipped code and ignores tests", async () => {
    const dir = join(work, "repo");
    await mkdir(join(dir, "pkg"), { recursive: true });
    await mkdir(join(dir, "tests"), { recursive: true });
    await writeFile(
      join(dir, "pkg", "denoise.py"),
      '"""Stub denoise module for Python 3.9"""\ndef denoise(mz):\n    return mz\n',
    );
    await writeFile(join(dir, "pkg", "engine.py"), "from unittest import mock  # noqa\n\ndef run():\n    return 1\n");
    await writeFile(join(dir, "tests", "test_x.py"), '"""Stub module for this test only"""\n');
    const r = await scanStubs({ path: dir });
    assert.equal(r.ok, false);
    assert.deepEqual(
      r.hits.map((h) => h.file.replace(dir, "")),
      ["/pkg/denoise.py"],
    );
    assert.match(formatStubReport(r), /denoise\.py:1/);
    await rm(join(dir, "pkg", "denoise.py"));
    assert.equal((await scanStubs({ path: dir })).ok, true);
  });
});

/** Dispatches events to registered handlers the way pi does: in order, first verdict wins. */
class Host {
  handlers = new Map<string, Array<(e: unknown, ctx: unknown) => unknown>>();
  tools = new Map<string, { execute: (...a: unknown[]) => Promise<{ content: Array<{ text: string }> }> }>();
  notices: string[] = [];
  on(event: string, h: (e: never, ctx: never) => unknown) {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), h as (e: unknown, ctx: unknown) => unknown]);
  }
  registerTool(tool: { name: string }) {
    this.tools.set(tool.name, tool as never);
  }
  async emit(event: string, payload: unknown): Promise<unknown> {
    for (const h of this.handlers.get(event) ?? []) {
      const r = await h(payload, { ui: { notify: (m: string) => this.notices.push(m) } });
      if (r) return r;
    }
    return undefined;
  }
  settle(text: string) {
    return this.emit("agent_before_settle", {
      context: { llmMessages: [{ role: "assistant", content: [{ type: "text", text }] }] },
    });
  }
}

describe("registered gate (guide): the specdenoise turn replayed", () => {
  it("guides the stub write instead of blocking it, re-prompts the unbacked claim, then accepts fresh evidence", async () => {
    const host = new Host();
    const logPath = join(work, "gate.jsonl");
    registerDeliveryGate(host, { mode: "guide", maxRounds: 2, logPath }, () => work);
    assert.deepEqual([...host.tools.keys()].sort(), ["verify_ci", "verify_deploy", "verify_stubs", "verify_web"]);

    const brief = (await host.emit("before_agent_start", {
      prompt: "Implement a website for spectral denoising and deploy it",
    })) as { message?: { content: string } };
    assert.match(brief?.message?.content ?? "", /verify_web/);

    const stubCommand = `ssh prod "cat > /opt/app/denoise.py << 'EOF'\n\\"\\"\\"Stub denoise module\\"\\"\\"\nEOF\n"`;
    const allowed = await host.emit("tool_call", {
      toolCallId: "s1",
      toolName: "bash",
      input: { command: stubCommand },
    });
    assert.equal(allowed, undefined, "nothing is blocked");
    const guided = (await host.emit("tool_result", {
      toolCallId: "s1",
      toolName: "bash",
      input: { command: stubCommand },
      content: [{ type: "text", text: "(no output)" }],
      isError: false,
    })) as { content?: Array<{ text?: string }> };
    assert.equal(guided?.content?.[0]?.text, "(no output)", "the real result is kept");
    assert.match(guided?.content?.[1]?.text ?? "", /Delivery guidance \(DG-STUB\)/);

    await host.emit("tool_call", {
      toolName: "write",
      input: { path: join(work, "static", "index.html"), content: "<p>x</p>" },
    });

    const first = (await host.settle("🎉 DEPLOYMENT COMPLETE!")) as {
      continue?: boolean;
      entries?: Array<{ content: string }>;
    };
    assert.equal(first?.continue, true);
    assert.match(first?.entries?.[0]?.content ?? "", /NOT DONE YET \(check 1\/2\)/);
    const second = (await host.settle("Done, it works.")) as { continue?: boolean };
    assert.equal(second?.continue, true);
    const gaveUp = (await host.settle("Really done.")) as { continue?: boolean; entries?: Array<{ content: string }> };
    assert.equal(gaveUp?.continue, undefined); // never overrides another handler's continue
    assert.match(gaveUp?.entries?.[0]?.content ?? "", /NOT verified/);
    assert.equal(host.notices.length, 1);

    // New turn: run real checks through the registered tools, then the claim stands.
    await host.emit("before_agent_start", { prompt: "please finish" });
    await host.emit("tool_result", { toolName: "bash", input: { command: "npm test" }, isError: false });
    const web = host.tools.get("verify_web");
    const stubs = host.tools.get("verify_stubs");
    assert.ok(web && stubs);
    const webOut = await web.execute("1", { url: `${referenceUrl}/` });
    assert.match(webOut.content[0]?.text ?? "", /^verify_web PASS/);
    await mkdir(join(work, "clean"), { recursive: true });
    const stubOut = await stubs.execute("2", { path: join(work, "clean") });
    assert.match(stubOut.content[0]?.text ?? "", /PASS/);
    // The ssh write counted as a deploy, so the claim also needs an outside probe.
    const deploy = host.tools.get("verify_deploy");
    assert.ok(deploy);
    await deploy.execute("3", { url: `${referenceUrl}/`, internal: true, health_path: "/" });
    assert.equal(await host.settle("Done. criterion | result | evidence ..."), undefined);

    const log = (await readFile(logPath, "utf8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    assert.ok(log.some((e) => e.event === "guided"));
    assert.ok(log.some((e) => e.event === "reprompt"));
    assert.ok(log.some((e) => e.event === "gave_up"));
  });

  it("audit_only never guides or re-prompts, but logs and notifies", async () => {
    const host = new Host();
    const logPath = join(work, "audit.jsonl");
    registerDeliveryGate(host, { mode: "audit_only", maxRounds: 3, logPath }, () => work);
    assert.equal(await host.emit("before_agent_start", { prompt: "ok deploy please" }), undefined);
    const call = await host.emit("tool_call", {
      toolName: "write",
      input: { path: "DELIVERY_SUMMARY.md", content: "x" },
    });
    assert.equal(call, undefined);
    assert.equal(await host.settle("🎉 Deployment complete"), undefined);
    assert.equal(host.notices.length, 1);
    const events = (await readFile(logPath, "utf8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l).event);
    assert.ok(events.includes("would_guide"));
    assert.ok(events.includes("would_reprompt"));
  });

  it("off registers nothing", () => {
    const host = new Host();
    assert.equal(
      registerDeliveryGate(host, { mode: "off", maxRounds: 3, logPath: join(work, "off.jsonl") }),
      undefined,
    );
    assert.equal(host.handlers.size, 0);
  });
});

describe("registered gate: hook semantics from the review", () => {
  it("leaves aborted runs alone, keeps earlier drafts, and orders evidence by call time", async () => {
    const host = new Host();
    registerDeliveryGate(host, { mode: "guide", maxRounds: 3, logPath: join(work, "gate2.jsonl") }, () => work);
    await host.emit("before_agent_start", { prompt: "Implement a dashboard service and deploy it" });
    await host.emit("tool_call", {
      toolCallId: "w0",
      toolName: "write",
      input: { path: join(work, "a.py"), content: "x=1" },
    });

    const text = { role: "assistant", content: [{ type: "text", text: "Deployment complete." }] };
    assert.equal(
      await host.emit("agent_before_settle", { outcome: "aborted", context: { llmMessages: [text] } }),
      undefined,
    );
    const draft = { type: "custom_message", customType: "other", content: "x", display: false };
    const r = (await host.emit("agent_before_settle", {
      outcome: "completed",
      entries: [draft],
      context: { llmMessages: [text] },
    })) as { entries?: unknown[] };
    assert.equal(r?.entries?.[0], draft);
    assert.equal(r?.entries?.length, 2);
    const viaContext = (await host.emit("agent_before_settle", {
      outcome: "completed",
      context: { contextMessages: [text] },
    })) as { entries?: unknown[] };
    assert.ok(viaContext?.entries?.length, "contextMessages alone still feeds the gate");

    // Parallel tools: the test was called BEFORE the write, its result arrives after.
    await host.emit("tool_call", { toolCallId: "t1", toolName: "bash", input: { command: "npm test" } });
    await host.emit("tool_call", {
      toolCallId: "w1",
      toolName: "write",
      input: { path: join(work, "b.py"), content: "y=2" },
    });
    await host.emit("tool_result", {
      toolCallId: "t1",
      toolName: "bash",
      input: { command: "npm test" },
      isError: false,
    });
  });

  it("a test run called before a write is stale even when its result arrives after the write", async () => {
    const proj = await mkdtemp(join(tmpdir(), "pe-order-"));
    await writeFile(join(proj, "package.json"), JSON.stringify({ scripts: { test: "node --test" } }));
    const host = new Host();
    registerDeliveryGate(host, { mode: "guide", maxRounds: 3, logPath: join(proj, "order.jsonl") }, () => proj);
    await host.emit("before_agent_start", { prompt: "fix the parser bug in b.py" });
    await host.emit("tool_call", { toolCallId: "t1", toolName: "bash", input: { command: "npm test" } });
    await host.emit("tool_call", {
      toolCallId: "w1",
      toolName: "write",
      input: { path: join(proj, "b.py"), content: "y=2" },
    });
    // The test ran against the code from before the write; its result is delivered after it.
    await host.emit("tool_result", {
      toolCallId: "t1",
      toolName: "bash",
      input: { command: "npm test" },
      isError: false,
    });
    const stale = (await host.settle("Fixed.")) as { entries?: Array<{ content: string }> };
    assert.match(stale?.entries?.at(-1)?.content ?? "", /local tests were not run after your last code change/);

    // A test that is called after the write is fresh: that problem is gone.
    await host.emit("tool_call", { toolCallId: "t2", toolName: "bash", input: { command: "npm test" } });
    await host.emit("tool_result", {
      toolCallId: "t2",
      toolName: "bash",
      input: { command: "npm test" },
      isError: false,
    });
    const fresh = (await host.settle("Fixed.")) as { entries?: Array<{ content: string }> } | undefined;
    assert.doesNotMatch(fresh?.entries?.at(-1)?.content ?? "", /local tests were not run/);
    await rm(proj, { recursive: true, force: true });
  });

  it("a new session starts clean: an earlier session's push and delivery class do not carry over", async () => {
    const proj = await mkdtemp(join(tmpdir(), "pe-reset-"));
    await writeFile(join(proj, "package.json"), JSON.stringify({ scripts: { test: "node --test" } }));
    const host = new Host();
    registerDeliveryGate(host, { mode: "guide", maxRounds: 3, logPath: join(proj, "reset.jsonl") }, () => proj);
    await host.emit("before_agent_start", { prompt: "Implement a dashboard service and deploy it" });
    await host.emit("tool_call", {
      toolCallId: "w1",
      toolName: "write",
      input: { path: join(proj, "a.py"), content: "x=1" },
    });
    await host.emit("tool_call", {
      toolCallId: "p1",
      toolName: "bash",
      input: { command: "git push origin HEAD" },
    });
    await host.emit("tool_result", {
      toolCallId: "p1",
      toolName: "bash",
      input: { command: "git push origin HEAD" },
      isError: false,
    });
    const before = (await host.settle("Deployment complete.")) as { entries?: Array<{ content: string }> };
    assert.match(before?.entries?.at(-1)?.content ?? "", /pushed but CI was not checked/);

    await host.emit("session_start", { reason: "new" });
    await host.emit("before_agent_start", { prompt: "rename the variable foo to bar" });
    assert.equal(await host.settle("Done."), undefined, "no claim is gated: nothing was changed in this session");
    await rm(proj, { recursive: true, force: true });
  });

  it("verify_stubs fails on a missing path and refuses option-like hosts", async () => {
    const missing = await scanStubs({ path: join(work, "no-such-dir") });
    assert.equal(missing.ok, false);
    assert.match(missing.error ?? "", /no such directory/);
    const bad = await scanStubs({ path: "/opt", host: "-oProxyCommand=touch /x" });
    assert.equal(bad.ok, false);
    assert.match(bad.error ?? "", /invalid host/);
  });
});
