/**
 * Issue #187: caps follow the gateway catalogue, cooldowns scope per model,
 * and the scheduler pass loop sleeps until something happens.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AdmissionController } from "../../src/gateway/AdmissionController.ts";
import { resolveGatewayConfig } from "../../src/gateway/config.ts";
import { gatewayCapacity, parseGatewayModels } from "../../src/models/gatewayCatalog.ts";
import { StreamStallWatchdog } from "../../src/workers/streamStall.ts";

const catalogue = parseGatewayModels({
  data: [
    { id: "big", ctx_per_request: 1000, slots: 9, x_active_limit: 6 },
    { id: "small", ctx_per_request: 1000, slots: 3 },
  ],
});

describe("caps follow the catalogue", () => {
  it("parses active_limit and derives capacity from it, falling back to slots", () => {
    assert.equal(catalogue.find((e) => e.id === "big")?.activeLimit, 6);
    assert.equal(gatewayCapacity(catalogue), 6);
    assert.equal(gatewayCapacity(catalogue.filter((e) => e.id === "small")), 3);
    assert.equal(gatewayCapacity([]), undefined);
  });

  it("the admission controller base concurrency follows catalogue capacity", () => {
    const c = new AdmissionController({ maxConcurrency: 4, reservedSlots: 1 });
    assert.equal(c.status().baseConcurrency, 3);
    c.applyGatewayCapacity(9);
    assert.equal(c.status().baseConcurrency, 8);
    const fixed = new AdmissionController({ maxConcurrency: 4, reservedSlots: 1, fixedConcurrency: true });
    fixed.applyGatewayCapacity(9);
    assert.equal(fixed.status().baseConcurrency, 3);
  });
});

describe("cooldown scope", () => {
  it("an unscoped 429 for one model does not block another model", async () => {
    let now = 1_000;
    const slept: number[] = [];
    const c = new AdmissionController({
      maxConcurrency: 4,
      jitterMs: 0,
      now: () => now,
      sleep: async (ms) => {
        slept.push(ms);
        now += ms;
      },
    });
    c.noteWait({ retryAfterMs: 5_000, retryable: true, source: "body", status: 429, provider: "p", model: "busy" });
    assert.equal(c.cooldownRemainingMs({ provider: "p", model: "other" }), 0);
    assert.equal(c.cooldownRemainingMs({ provider: "p", model: "busy" }), 5_000);
    await c.awaitCooldown({ provider: "p", model: "other" });
    assert.deepEqual(slept, []);
  });

  it("scope global stays process-wide, and an unidentified model falls back to process-wide", () => {
    const c = new AdmissionController({ maxConcurrency: 4, now: () => 0 });
    c.noteWait({ retryAfterMs: 5_000, retryable: true, source: "body", scope: "global", provider: "p", model: "a" });
    assert.equal(c.cooldownRemainingMs({ provider: "p", model: "other" }), 5_000);
    const d = new AdmissionController({ maxConcurrency: 4, now: () => 0 });
    d.noteWait({ retryAfterMs: 5_000, retryable: true, source: "body", status: 429 });
    assert.equal(d.cooldownRemainingMs({ provider: "p", model: "x" }), 5_000);
  });
});

describe("follow-ups", () => {
  it("catalogue capacity never lowers the default ceiling and tolerates active > limit", async () => {
    const c = new AdmissionController({ maxConcurrency: 4, reservedSlots: 1, jitterMs: 0 });
    c.applyGatewayCapacity(9);
    const slots = [];
    for (let i = 0; i < 6; i++) slots.push(await c.acquire());
    c.applyGatewayCapacity(1);
    assert.equal(c.status().baseConcurrency, 3, "floor is the default");
    let got = false;
    const pending = c.acquire().then((s) => {
      got = true;
      return s;
    });
    for (const s of slots.slice(0, 3)) s.release();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(got, false, "3 held, limit 3: still waiting");
    slots[3]?.release();
    (await pending).release();
    assert.equal(got, true);
  });

  it("first-token window is longer than the between-token window", () => {
    process.env.PI_GATEWAY_FIRST_TOKEN_STALL_MS = "15m";
    const set: number[] = [];
    let fired = 0;
    const w = new StreamStallWatchdog({
      stallMs: 300_000,
      firstTokenMs: 900_000,
      onStall: () => fired++,
      setTimer: (_fn, ms) => {
        set.push(ms);
        return { clear: () => undefined };
      },
    });
    w.arm();
    w.token();
    assert.deepEqual(set, [900_000, 300_000]);
    assert.equal(resolveGatewayConfig().firstTokenStallMs, 900_000);
    assert.equal(fired, 0);
  });
});
