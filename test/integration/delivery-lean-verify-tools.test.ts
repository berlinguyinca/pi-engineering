/**
 * Lean mode and the delivery gate's verify_* tools: deferred (not declared) until the gate
 * classifies the conversation as a delivery task, then declared in the same before_agent_start
 * that injects the brief naming them. Other active tools are never touched.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, test } from "node:test";
import { registerDeliveryGate } from "../../src/delivery/register.ts";
import { DELIVERY_VERIFY_TOOLS, setSessionToolProfile } from "../../src/tools/leanTools.ts";

const FOREIGN = ["read", "bash", "edit", "ledger_claim"];
let work = "";
before(async () => {
  work = await mkdtemp(join(tmpdir(), "pi-eng-lean-verify-"));
});
after(async () => rm(work, { recursive: true, force: true }));
afterEach(() => setSessionToolProfile(undefined));

/** pi's rules: a direct tool activates on registration unless defaultActive is false; setActiveTools replaces the set. */
class Host {
  handlers = new Map<string, Array<(e: unknown, ctx: unknown) => unknown>>();
  tools = new Map<string, { name: string; exposure?: string; defaultActive?: boolean }>();
  active = [...FOREIGN];
  setCalls = 0;
  on(event: string, h: (e: never, ctx: never) => unknown) {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), h as (e: unknown, ctx: unknown) => unknown]);
  }
  registerTool(tool: { name: string; exposure?: string; defaultActive?: boolean }) {
    this.tools.set(tool.name, tool);
    const direct = tool.exposure === undefined || tool.exposure === "direct";
    if (direct && tool.defaultActive !== false) this.active.push(tool.name);
  }
  getActiveTools() {
    return [...this.active];
  }
  setActiveTools(names: string[]) {
    this.setCalls++;
    this.active = [...names];
  }
  async emit(event: string, payload: unknown): Promise<unknown> {
    for (const h of this.handlers.get(event) ?? []) {
      const r = await h(payload, {});
      if (r) return r;
    }
    return undefined;
  }
}

function gate(profile: "lean" | "all") {
  setSessionToolProfile(profile);
  const host = new Host();
  registerDeliveryGate(host, { mode: "guide", maxRounds: 2, logPath: join(work, `${profile}.jsonl`) }, () => work);
  return host;
}

const declaredVerify = (h: Host) => h.active.filter((n) => DELIVERY_VERIFY_TOOLS.includes(n));

test("lean: verify_* are registered deferred and not declared before a delivery task", async () => {
  const h = gate("lean");
  for (const name of DELIVERY_VERIFY_TOOLS) {
    assert.equal(h.tools.get(name)?.exposure, "deferred", `${name} stays callable from codemode`);
    assert.equal(h.tools.get(name)?.defaultActive, false);
  }
  assert.deepEqual(declaredVerify(h), []);
  assert.equal(await h.emit("before_agent_start", { prompt: "what does this function do?" }), undefined);
  assert.deepEqual(declaredVerify(h), [], "an ordinary question declares nothing");
  assert.equal(h.setCalls, 0);
});

test("lean: a delivery task declares all four alongside the brief that names them, keeping every other tool in order", async () => {
  const h = gate("lean");
  const brief = (await h.emit("before_agent_start", {
    prompt: "Implement a website for spectral denoising and deploy it",
  })) as { message?: { content: string } };
  assert.match(brief?.message?.content ?? "", /verify_web/);
  assert.deepEqual(h.active, [...FOREIGN, ...DELIVERY_VERIFY_TOOLS]);
  // The classification is sticky for the conversation; a later prompt adds nothing twice.
  await h.emit("before_agent_start", { prompt: "please finish" });
  assert.deepEqual(h.active, [...FOREIGN, ...DELIVERY_VERIFY_TOOLS]);
  assert.equal(h.setCalls, 1, "declared once, so the prompt prefix changes once");
});

test("all: verify_* are declared from the start, as before", async () => {
  const h = gate("all");
  assert.deepEqual(declaredVerify(h), [...DELIVERY_VERIFY_TOOLS]);
  await h.emit("before_agent_start", { prompt: "Implement a website for spectral denoising and deploy it" });
  assert.equal(h.setCalls, 0);
});

test("audit_only never changes what the model sees, so it declares nothing", async () => {
  setSessionToolProfile("lean");
  const h = new Host();
  registerDeliveryGate(h, { mode: "audit_only", maxRounds: 2, logPath: join(work, "audit.jsonl") }, () => work);
  await h.emit("before_agent_start", { prompt: "Implement a website for spectral denoising and deploy it" });
  assert.deepEqual(declaredVerify(h), []);
});
