/**
 * History trimming through Pi's REAL ExtensionRunner: the repo's extension factory is loaded
 * by Pi's own loader and `emitContext` runs the registered `context` handlers exactly as it
 * does before each model call.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import legacyFactory from "../../extensions/index.ts";
import { startPiSession } from "../support/piSession.ts";

const big = (n: number) => "d".repeat(n);
function history(n: number): any[] {
  const msgs: any[] = [{ role: "user", content: [{ type: "text", text: "do the task" }], timestamp: 1 }];
  for (let i = 0; i < n; i++) {
    msgs.push({
      role: "assistant",
      content: [
        { type: "toolCall", id: `t${i}`, name: "write", arguments: { path: `src/f${i}.ts`, content: big(9000) } },
      ],
      timestamp: 2 + i,
    });
    msgs.push({
      role: "toolResult",
      toolCallId: `t${i}`,
      toolName: "bash",
      content: [{ type: "text", text: big(9000) }],
      isError: false,
      timestamp: 3 + i,
    });
  }
  return msgs;
}

test("emitContext trims old history, keeps the recent window, and does not touch the input", async () => {
  delete process.env.PI_HISTORY_TRIM_ENABLED;
  const pi = await startPiSession({ factories: [(api: never) => legacyFactory(api)] });
  try {
    assert.ok(pi.piHandlerCount("context") >= 1);
    const runner = pi.session.extensionRunner as unknown as { emitContext(m: unknown[]): Promise<any[]> };
    const input = history(30);
    const before = JSON.stringify(input);
    const out = await runner.emitContext(input);
    assert.equal(JSON.stringify(input), before, "input untouched");
    const sent = JSON.stringify(out);
    assert.ok(sent.length < before.length / 2, `expected a large reduction, got ${before.length} -> ${sent.length}`);
    // First write is elided, with its path kept.
    const first = out.find((m) => m.role === "assistant");
    assert.equal(first.content[0].arguments.path, "src/f0.ts");
    assert.match(first.content[0].arguments.content, /^\[elided by pi-engineering: 9,000 chars written to src\/f0\.ts/);
    // The last tool call and result are whole.
    const last = out[out.length - 2];
    assert.equal(last.content[0].arguments.content.length, 9000);
    assert.equal(out[out.length - 1].content[0].text.length, 9000);
    // The user message is intact and the ordering/pairing is preserved.
    assert.equal(out[0].content[0].text, "do the task");
    assert.deepEqual(
      out.map((m) => m.role),
      input.map((m) => m.role),
    );
    // Same input, same bytes (determinism through the runner).
    assert.equal(JSON.stringify(await runner.emitContext(input)), sent);
    // A short conversation passes through unchanged.
    const short = history(3);
    assert.equal(JSON.stringify(await runner.emitContext(short)), JSON.stringify(short));
  } finally {
    await pi.close();
  }
});

test("trimming runs after the session-handoff projection, so a handoff still hides the old transcript", async () => {
  // Regression: trim registered before the planner's `context` handler rewrote pre-handoff
  // messages first; the projection fingerprints exact bytes, so trimmed messages no longer
  // matched and the hidden transcript was sent again beside the handoff summary.
  delete process.env.PI_HISTORY_TRIM_ENABLED;
  const pi = await startPiSession({ factories: [(api: never) => legacyFactory(api)] });
  try {
    const manager = (pi.session as unknown as { sessionManager: any }).sessionManager;
    // > 40k chars of elidable content before the marker, well outside the keep window.
    for (const message of history(30)) manager.appendMessage(message);
    manager.appendCustomEntry("engineering-session-handoff", { rendered: "bounded handoff summary" });
    // Enough successor work that the pre-marker region is far outside the keep window.
    manager.appendMessage({
      role: "user",
      content: [{ type: "text", text: "continue after handoff" }],
      timestamp: 900,
    });
    const runner = pi.session.extensionRunner as unknown as { emitContext(m: unknown[]): Promise<any[]> };
    const out = await runner.emitContext(manager.buildSessionContext().messages);
    const sent = JSON.stringify(out);
    assert.match(sent, /Session handoff \(earlier transcript retained on disk\)/);
    assert.match(sent, /bounded handoff summary/);
    assert.doesNotMatch(sent, /src\/f0\.ts/, "a pre-handoff write leaked into the request");
    assert.doesNotMatch(sent, /elided by pi-engineering/, "hidden messages must be dropped, not trimmed and resent");
    assert.match(sent, /continue after handoff/);
  } finally {
    await pi.close();
  }
});
