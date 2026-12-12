/**
 * Herdr handoff instead of compaction: detection, the handoff point, the
 * no-compaction rule, the answer-only guidance and the ask bridge. Real
 * objects only; the extension host is a plain object that collects handlers.
 */
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { registerAutoCompaction, tunedCompactionTokens } from "../../src/compaction/autoTune.ts";
import {
  ASK_PREFIX,
  contextStatus,
  createAskBridge,
  handoffAtTokens,
  isInHerdrPane,
  isReadOnlyBash,
  registerHandoffGuidance,
} from "../../src/handoff/herdrHandoff.ts";
import { resetTelemetrySinks, setTelemetrySink } from "../../src/telemetry/sink.ts";

type Handler = (event: never, ctx: never) => unknown;
class Host {
  handlers = new Map<string, Handler[]>();
  sent: string[] = [];
  onSend: (text: string) => void = () => {};
  on(event: string, handler: Handler): void {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), handler]);
  }
  async emit(event: string, payload: unknown, ctx: unknown = {}): Promise<unknown[]> {
    const out: unknown[] = [];
    for (const handler of this.handlers.get(event) ?? []) out.push(await handler(payload as never, ctx as never));
    return out;
  }
  sendUserMessage(text: string): void {
    this.sent.push(text);
    this.onSend(text);
  }
}

afterEach(() => resetTelemetrySinks());

test("isInHerdrPane honours HERDR_PANE_ID and the PI_HERDR_HANDOFF opt-out", () => {
  assert.equal(isInHerdrPane({}), false);
  assert.equal(isInHerdrPane({ HERDR_PANE_ID: "p1" }), true);
  for (const off of ["0", "false", "OFF", "no"])
    assert.equal(isInHerdrPane({ HERDR_PANE_ID: "p1", PI_HERDR_HANDOFF: off }), false);
  assert.equal(isInHerdrPane({ HERDR_PANE_ID: "p1", PI_HERDR_HANDOFF: "1" }), true);
});

test("handoffAtTokens: qwen4 (131072 / 32768) is 90112; a 200k / 32k model is 140000", () => {
  const qwen = tunedCompactionTokens({ contextWindow: 131_072, maxTokens: 32_768 })!;
  assert.equal(qwen.reserveTokens, 32_768);
  assert.equal(handoffAtTokens(131_072, qwen.reserveTokens), 90_112);
  const big = tunedCompactionTokens({ contextWindow: 200_000, maxTokens: 32_768 })!;
  assert.equal(big.reserveTokens, 32_768);
  assert.equal(handoffAtTokens(200_000, big.reserveTokens), Math.min(140_000, 200_000 - 32_768 - 8192));
  assert.equal(handoffAtTokens(200_000, big.reserveTokens), 140_000);
  assert.equal(handoffAtTokens(1000, 65_536), 0);
});

test("contextStatus: due at the handoff point, unknown sizes stay null", () => {
  const at = contextStatus({ tokens: 90_112, window: 131_072, reserveTokens: 32_768, inHerdrPane: true });
  assert.deepEqual(at, {
    tokens: 90_112,
    window: 131_072,
    handoffAtTokens: 90_112,
    handoffDue: true,
    inHerdrPane: true,
    compactionSuppressed: true,
  });
  assert.equal(
    contextStatus({ tokens: 90_111, window: 131_072, reserveTokens: 32_768, inHerdrPane: false }).handoffDue,
    false,
  );
  const unknown = contextStatus({ tokens: null, window: null, reserveTokens: undefined, inHerdrPane: false });
  assert.equal(unknown.handoffAtTokens, null);
  assert.equal(unknown.handoffDue, false);
  assert.equal(unknown.compactionSuppressed, false);
});

test("autoTune in a herdr pane: no turn_end trigger; threshold and overflow compaction are cancelled", async () => {
  const notices: string[] = [];
  setTelemetrySink((n) => notices.push(n.text));
  const host = new Host();
  assert.equal(registerAutoCompaction(host, { inHerdrPane: true, enabled: false }), true);
  assert.equal(host.handlers.has("turn_end"), false);
  const ui: string[] = [];
  const ctx = { ui: { notify: (m: string) => ui.push(m) } };
  assert.deepEqual(await host.emit("session_before_compact", { reason: "threshold" }, ctx), [{ cancel: true }]);
  assert.deepEqual(await host.emit("session_before_compact", { reason: "overflow", willRetry: true }, ctx), [
    { cancel: true },
  ]);
  // Repeats still cancel but do not spam the UI.
  await host.emit("session_before_compact", { reason: "overflow" }, ctx);
  await host.emit("session_before_compact", { reason: "overflow" }, ctx);
  assert.equal(ui.length, 1);
  assert.match(ui[0]!, /herdr/);
  assert.ok(notices.some((n) => /overflow/.test(n)));
  // A manual /compact is the user's own explicit act.
  assert.deepEqual(await host.emit("session_before_compact", { reason: "manual" }, ctx), [undefined]);
});

test("autoTune outside a herdr pane is unchanged: turn_end trigger registered, overflow not cancelled", async () => {
  const host = new Host();
  assert.equal(registerAutoCompaction(host, { inHerdrPane: false }), true);
  assert.ok(host.handlers.has("turn_end"));
  // No model known: the content handler stands aside and Pi's own compaction proceeds.
  const results = await host.emit("session_before_compact", { reason: "overflow" }, { model: undefined });
  assert.deepEqual(results, [undefined]);
});

test("isReadOnlyBash is conservative", () => {
  for (const ok of [
    "ls -la",
    "git status",
    "git log --oneline | head -5",
    "cat a.txt && wc -l a.txt",
    "find . -name x",
  ])
    assert.equal(isReadOnlyBash(ok), true, ok);
  for (const bad of [
    "rm -rf x",
    "echo hi > f",
    "git commit -m x",
    "find . -delete",
    "ls; rm x",
    "cat a | tee b",
    "npm test",
    "sed -i s/a/b/ f",
  ])
    assert.equal(isReadOnlyBash(bad), false, bad);
});

test("handed-off guidance is appended to mutating tool results and never blocks", async () => {
  const host = new Host();
  let state: { state: "handed_off" | "active"; successor: { paneId?: string } | null; since: string | null } = {
    state: "active",
    successor: null,
    since: null,
  };
  registerHandoffGuidance(host, () => state);
  const result = (toolName: string, input: unknown) =>
    host.emit("tool_result", { toolName, input, content: [{ type: "text", text: "done" }] }) as Promise<
      Array<{ content: Array<{ text: string }> } | undefined>
    >;
  assert.deepEqual(await result("write", { path: "a" }), [undefined]);
  state = { state: "handed_off", successor: { paneId: "w1-3" }, since: "2026-12-09T00:00:00Z" };
  const written = (await result("write", { path: "a" }))[0]!;
  assert.equal(written.content[0]!.text, "done");
  assert.match(
    written.content[1]!.text,
    /This session has handed off to w1-3\. Answer questions only; the successor owns the work now\./,
  );
  assert.ok((await result("bash", { command: "npm test" }))[0]);
  assert.deepEqual(await result("bash", { command: "git status" }), [undefined]);
  assert.deepEqual(await result("read", { path: "a" }), [undefined]);
});

test("ask bridge: injects the prefixed question and resolves with the turn's final assistant text", async () => {
  const host = new Host();
  const bridge = createAskBridge(host);
  host.onSend = (text) => {
    setTimeout(
      () =>
        void host.emit("agent_end", {
          messages: [
            { role: "user", content: text },
            { role: "assistant", content: [{ type: "text", text: "thinking" }, { type: "toolCall" }] },
            { role: "toolResult", content: [] },
            { role: "assistant", content: [{ type: "text", text: "  the answer is 42  " }] },
          ],
        }),
      5,
    );
  };
  assert.equal(await bridge.ask("what is the answer?", 5000), "the answer is 42");
  assert.equal(host.sent[0], `${ASK_PREFIX}what is the answer?`);
  assert.ok(host.sent[0]!.startsWith("[Question from your successor session, which has taken over your work."));
});

test("ask bridge: a turn that never ends times out, calls onTimeout and frees the bridge", async () => {
  const host = new Host();
  let aborted = 0;
  const bridge = createAskBridge(host, { onTimeout: () => aborted++ });
  await assert.rejects(bridge.ask("hello?", 30), /timeout/);
  assert.equal(aborted, 1);
  host.onSend = () =>
    setTimeout(() => void host.emit("agent_end", { messages: [{ role: "assistant", content: "ok" }] }), 1);
  assert.equal(await bridge.ask("again?", 1000), "ok");
});
