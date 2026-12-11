import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { classifyPrompt, requiredRoutes } from "../../src/delivery/classify.ts";
import { deliveryGateFromEnv } from "../../src/delivery/config.ts";
import { DeliveryState, evaluateSettle, gateMessage } from "../../src/delivery/gate.ts";
import { lastAssistantText } from "../../src/delivery/register.ts";

const SPEC = `# Implementation Specification — WCMC SpecDenoise Platform v1.0\n\nImplement a standalone, production-ready spectral denoising platform.\nThe platform must provide a public-facing scientific website, a documented REST API and an MCP service.\n${"Detail. ".repeat(250)}\nDeploy into our existing infrastructure.`;

describe("classifyPrompt", () => {
  it("treats a pasted spec as a delivery with web and deploy surfaces", () => {
    const c = classifyPrompt(SPEC);
    assert.equal(c.delivery, true);
    assert.equal(c.web, true);
    assert.equal(c.deploy, true);
  });
  it("leaves questions and small asks alone", () => {
    assert.equal(classifyPrompt("why is the dns not done yet?").delivery, false);
    assert.equal(classifyPrompt("rename this variable").delivery, false);
  });
  it("short build or deploy asks are deliveries", () => {
    assert.equal(classifyPrompt("build a dashboard for the QC data").delivery, true);
    assert.equal(classifyPrompt("ok deploy please").delivery, true);
  });
});

function specdenoiseState(): DeliveryState {
  const s = new DeliveryState();
  s.onPrompt(classifyPrompt(SPEC), SPEC);
  s.recordMutation(s.nextSeq(), { web: true }); // static/index.html
  s.recordMutation(s.nextSeq(), { deploy: true }); // systemctl start on the host
  s.noteUrls("curl -s https://specdenoise.metabolomics.us/healthz");
  return s;
}

describe("evaluateSettle: the specdenoise completion claims", () => {
  it("refuses '🎉 DEPLOYMENT COMPLETE' backed by nothing, and names the next actions", () => {
    const v = evaluateSettle(specdenoiseState(), "## 🎉 DEPLOYMENT COMPLETE!\nAll endpoints ✅ operational.");
    assert.equal(v.pass, false);
    assert.equal(v.claim, true);
    assert.equal(v.problems.length, 3); // no test, no browser, no outside probe
    assert.match(v.next.join("\n"), /verify_web with url=https:\/\/specdenoise\.metabolomics\.us\/healthz/);
    assert.match(v.next.join("\n"), /verify_deploy/);
  });

  it("curl-only evidence is not enough, but passing checks after the last change are", () => {
    const s = specdenoiseState();
    s.recordCheck({ kind: "test", seq: s.nextSeq(), ok: true, summary: "pytest" });
    s.recordCheck({ kind: "web", seq: s.nextSeq(), ok: true, summary: "0 defects" });
    assert.equal(evaluateSettle(s, "Deployment complete.").pass, false); // no outside probe yet
    s.recordCheck({ kind: "deploy", seq: s.nextSeq(), ok: true, summary: "all checks passed" });
    assert.equal(evaluateSettle(s, "Deployment complete.").pass, true);
  });

  it("evidence older than the last change does not count", () => {
    const s = specdenoiseState();
    s.recordCheck({ kind: "test", seq: s.nextSeq(), ok: true, summary: "pytest" });
    s.recordCheck({ kind: "web", seq: s.nextSeq(), ok: true, summary: "ok" });
    s.recordCheck({ kind: "deploy", seq: s.nextSeq(), ok: true, summary: "ok" });
    s.recordMutation(s.nextSeq(), { web: true });
    const v = evaluateSettle(s, "Everything works now.");
    assert.equal(v.pass, false);
    assert.ok(v.problems.some((p) => /after your last change/.test(p)));
  });

  it("a failed check is reported with its summary", () => {
    const s = specdenoiseState();
    s.recordCheck({ kind: "web", seq: s.nextSeq(), ok: false, summary: "7 defect(s)" });
    assert.ok(evaluateSettle(s, "The website is live.").problems.some((p) => p.includes("7 defect(s)")));
  });

  it("stand-in code holds completion until verify_stubs passes after it", () => {
    const s = new DeliveryState();
    s.onPrompt(classifyPrompt("ok deploy please"), "");
    s.recordStub(s.nextSeq(), { rule: "DG-STUB", reason: "r", evidence: "denoise.py: Stub denoise module" });
    s.recordCheck({ kind: "test", seq: s.nextSeq(), ok: true, summary: "x" });
    assert.ok(evaluateSettle(s, "Fixed.").problems.some((p) => /Stand-in code/.test(p)));
    s.recordCheck({ kind: "stubs", seq: s.nextSeq(), ok: true, summary: "0 hits" });
    assert.equal(evaluateSettle(s, "Fixed.").pass, true);
  });

  it("asking permission the delivery already grants is sent back", () => {
    const s = specdenoiseState();
    const v = evaluateSettle(s, "The code is ready in the branch. Would you like me to deploy it now?");
    assert.equal(v.askedPermission, true);
    assert.equal(v.pass, false);
  });

  it("short completion phrasings are claims", () => {
    for (const t of [
      "Really done.",
      "Done.",
      "All done!",
      "Everything is complete.",
      "All three pages render correctly. Done.",
      "The site is done.",
    ])
      assert.equal(evaluateSettle(specdenoiseState(), t).claim, true, t);
    assert.equal(evaluateSettle(specdenoiseState(), "Here is what I have done so far and what remains.").claim, false);
  });

  it("does nothing for plain answers or claims in sessions with no changes and no delivery", () => {
    const s = new DeliveryState();
    s.onPrompt(classifyPrompt("why is CI red?"), "");
    assert.equal(evaluateSettle(s, "CI is red because the lint step fails on line 3.").pass, true);
    assert.equal(evaluateSettle(s, "That issue is fixed upstream in v2.").pass, true);
  });

  it("the re-prompt is numbered, short and ends with the report format", () => {
    const v = evaluateSettle(specdenoiseState(), "🎉 Done");
    const msg = gateMessage(v, 1, 3);
    assert.match(msg, /^NOT DONE YET \(check 1\/3\)/);
    assert.match(msg, /\n1\. /);
    assert.match(msg, /criterion \| result \| evidence/);
    assert.ok(msg.length < 1500);
  });
});

describe("lastAssistantText", () => {
  it("reads the last assistant text parts", () => {
    const text = lastAssistantText([
      { role: "user", content: "deploy" },
      { role: "assistant", content: [{ type: "text", text: "first" }] },
      { role: "toolResult", content: [{ type: "text", text: "ok" }] },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "x" },
          { type: "text", text: "🎉 complete" },
        ],
      },
    ]);
    assert.equal(text, "🎉 complete");
  });
});

describe("deliveryGateFromEnv", () => {
  it("defaults to guide, honours off and audit_only, and guides on any unrecognised value", () => {
    assert.equal(deliveryGateFromEnv({}).mode, "guide");
    assert.equal(deliveryGateFromEnv({ PI_DELIVERY_GATE: "" }).mode, "guide");
    assert.equal(deliveryGateFromEnv({ PI_DELIVERY_GATE: "audit_only" }).mode, "audit_only");
    assert.equal(deliveryGateFromEnv({ PI_DELIVERY_GATE: "off" }).mode, "off");
    assert.equal(deliveryGateFromEnv({ PI_DELIVERY_GATE: "enforce" }).mode, "guide");
    assert.equal(deliveryGateFromEnv({ PI_DELIVERY_GATE: "guide" }).mode, "guide");
    assert.equal(deliveryGateFromEnv({ PI_DELIVERY_GATE: "guided" }).mode, "guide");
    assert.equal(deliveryGateFromEnv({ PI_DELIVERY_MAX_ROUNDS: "5" }).maxRounds, 5);
    assert.equal(deliveryGateFromEnv({}).maxRounds, 3);
  });
});

describe("required routes come from the request, not the model", () => {
  const prompt =
    "Build a small static website in this directory with three pages: a home page, /about and /contact, sharing one navigation bar. Serve it with python3 -m http.server 8765.";

  it("extracts site routes and ignores filesystem paths, API endpoints and source files", () => {
    assert.deepEqual(classifyPrompt(prompt).routes, ["/about", "/contact"]);
    assert.deepEqual(
      requiredRoutes(
        "pages /compare, /batch and /docs; code in /opt/app and /Users/x/repo; call /v1/classify or /api/x; see /README.md",
      ),
      ["/compare", "/batch", "/docs"],
    );
  });

  it("a passing verify_web that checked renamed pages (about.html) does not satisfy /about", () => {
    const s = new DeliveryState();
    s.onPrompt(classifyPrompt(prompt), prompt);
    s.recordMutation(s.nextSeq(), { web: true });
    s.recordCheck({
      kind: "web",
      seq: s.nextSeq(),
      ok: true,
      summary: "0 defect(s)",
      covered: ["/", "/index.html", "/about.html", "/contact.html"],
    });
    const v = evaluateSettle(s, "All three pages render correctly. Done.");
    assert.equal(v.pass, false);
    assert.ok(v.problems.some((p) => p.includes("/about, /contact")));
    s.recordCheck({
      kind: "web",
      seq: s.nextSeq(),
      ok: true,
      summary: "0 defect(s)",
      covered: ["/", "/about", "/contact"],
    });
    assert.equal(evaluateSettle(s, "Done.").pass, true);
  });
});
