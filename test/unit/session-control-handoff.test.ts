/**
 * Herdr handoff over the real per-session unix socket: status.context, the
 * `ask` op (busy / round-trip / idempotent / timeout) and the `handoff` op
 * with its answer-only guidance. Real server, real client, real socket in a
 * directory under the worktree; the extension host is a plain handler collector.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { ASK_PREFIX, contextStatus, createAskBridge, registerHandoffGuidance } from "../../src/handoff/herdrHandoff.ts";
import {
  type ControlReply,
  askSession,
  requestSession,
  setSessionHandoff,
  startSessionControl,
} from "../../src/sessionControl/SessionControl.ts";

type Handler = (event: never, ctx: never) => unknown;
class Host {
  handlers = new Map<string, Handler[]>();
  sent: string[] = [];
  answer = (_text: string): string | undefined => "an answer";
  on(event: string, handler: Handler): void {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), handler]);
  }
  async emit(event: string, payload: unknown): Promise<unknown[]> {
    const out: unknown[] = [];
    for (const handler of this.handlers.get(event) ?? []) out.push(await handler(payload as never, {} as never));
    return out;
  }
  /** Like pi: starts a run that ends with agent_end. */
  sendUserMessage(text: string): void {
    this.sent.push(text);
    const answer = this.answer(text);
    if (answer === undefined) return;
    setTimeout(
      () =>
        void this.emit("agent_end", { messages: [{ role: "assistant", content: [{ type: "text", text: answer }] }] }),
      20,
    );
  }
}

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true });
});
async function setup(options: { idle?: () => boolean; context?: () => ReturnType<typeof contextStatus> } = {}) {
  const dir = await mkdtemp(join(process.cwd(), ".test-handoff-"));
  dirs.push(dir);
  const host = new Host();
  const bridge = createAskBridge(host);
  const control = await startSessionControl({
    rootDir: join(dir, "c"),
    cwd: dir,
    sessionId: "s1",
    getContext:
      options.context ??
      (() => contextStatus({ tokens: 95_000, window: 131_072, reserveTokens: 32_768, inHerdrPane: true })),
    ask: { isIdle: options.idle ?? (() => true), run: (text, timeoutMs) => bridge.ask(text, timeoutMs) },
  });
  registerHandoffGuidance(host, () => control.handoff);
  return { host, control, descriptor: control.descriptor };
}
const must = (reply: ControlReply) => {
  assert.equal(reply.ok, true, JSON.stringify(reply));
  return reply as Extract<ControlReply, { ok: true }>;
};

test("status carries context and an active handoff by default", async () => {
  const { control, descriptor } = await setup();
  try {
    const { data } = must(await requestSession(descriptor, { version: 1, op: "status" }));
    assert.deepEqual(data.context, {
      tokens: 95_000,
      window: 131_072,
      handoffAtTokens: 90_112,
      handoffDue: true,
      inHerdrPane: true,
      compactionSuppressed: true,
    });
    assert.deepEqual(data.handoff, { state: "active", successor: null, since: null });
  } finally {
    await control.close();
  }
});

test("ask is busy when the session is not idle, without touching the session", async () => {
  let idle = false;
  const { host, control, descriptor } = await setup({ idle: () => idle });
  try {
    const reply = await askSession(descriptor, "hello?");
    assert.deepEqual(reply, { version: 1, ok: false, error: "busy" });
    assert.equal(host.sent.length, 0);
    idle = true;
    assert.equal(must(await askSession(descriptor, "hello?", { timeoutMs: 5000 })).answer, "an answer");
  } finally {
    await control.close();
  }
});

test("ask round-trip returns the answer; the same messageId is not asked twice", async () => {
  const { host, control, descriptor } = await setup();
  try {
    const messageId = randomUUID();
    const first = must(await askSession(descriptor, "why did you pick X?", { messageId, timeoutMs: 5000 }));
    assert.equal(first.answer, "an answer");
    assert.equal(first.data.sessionId, "s1");
    assert.equal(host.sent[0], `${ASK_PREFIX}why did you pick X?`);
    const again = must(await askSession(descriptor, "why did you pick X?", { messageId, timeoutMs: 5000 }));
    assert.equal(again.answer, "an answer");
    assert.equal(host.sent.length, 1);
    // A new id is a new question.
    must(await askSession(descriptor, "another?", { timeoutMs: 5000 }));
    assert.equal(host.sent.length, 2);
  } finally {
    await control.close();
  }
});

test("a second concurrent ask is busy; a repeated id while pending joins the same answer", async () => {
  const { host, control, descriptor } = await setup();
  try {
    host.answer = () => "slow answer";
    const id = randomUUID();
    const pending = askSession(descriptor, "q1", { messageId: id, timeoutMs: 5000 });
    await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual(await askSession(descriptor, "q2", { timeoutMs: 5000 }), { version: 1, ok: false, error: "busy" });
    assert.equal(must(await askSession(descriptor, "q1", { messageId: id, timeoutMs: 5000 })).answer, "slow answer");
    assert.equal(must(await pending).answer, "slow answer");
    assert.equal(host.sent.length, 1);
  } finally {
    await control.close();
  }
});

test("ask times out when the turn never finishes, and the session can be asked again", async () => {
  const { host, control, descriptor } = await setup();
  try {
    host.answer = () => undefined;
    assert.deepEqual(await askSession(descriptor, "stuck?", { timeoutMs: 50 }), {
      version: 1,
      ok: false,
      error: "timeout",
    });
    host.answer = () => "recovered";
    assert.equal(must(await askSession(descriptor, "again?", { timeoutMs: 5000 })).answer, "recovered");
  } finally {
    await control.close();
  }
});

test("ask validates text, ids and timeouts", async () => {
  const { control, descriptor } = await setup();
  try {
    const send = (extra: Record<string, unknown>) =>
      requestSession(descriptor, { version: 1, op: "ask", messageId: randomUUID(), text: "ok", ...extra } as never);
    assert.deepEqual(await send({ text: "bad\u0007bell" }), { version: 1, ok: false, error: "invalid_ask" });
    assert.deepEqual(await send({ text: "   " }), { version: 1, ok: false, error: "invalid_ask" });
    assert.deepEqual(await send({ text: "x".repeat(8193) }), { version: 1, ok: false, error: "invalid_ask" });
    assert.deepEqual(await send({ messageId: "nope" }), { version: 1, ok: false, error: "invalid_message_id" });
    assert.deepEqual(await send({ timeoutMs: -5 }), { version: 1, ok: false, error: "invalid_timeout" });
    // Exactly 8192 bytes of text, with newlines and tabs, is accepted past the old 8 KiB request cap.
    const big = `${"a\n\t".repeat(2730)}ab`;
    assert.equal(Buffer.byteLength(big), 8192);
    assert.equal(must(await send({ text: big, timeoutMs: 5000 })).answer, "an answer");
  } finally {
    await control.close();
  }
});

test("handoff op stores the mode, shows it in status, and the session stays answer-only with guidance", async () => {
  const { host, control, descriptor } = await setup();
  try {
    const messageId = randomUUID();
    const reply = must(
      await requestSession(descriptor, {
        version: 1,
        op: "handoff",
        messageId,
        state: "handed_off",
        successor: { paneId: "w1-7", sessionId: "succ-1", handoffId: "h-1" },
      }),
    );
    assert.equal(reply.data.handoff?.state, "handed_off");
    assert.deepEqual(reply.data.handoff?.successor, { paneId: "w1-7", sessionId: "succ-1", handoffId: "h-1" });
    const since = reply.data.handoff!.since;
    assert.ok(since);
    // Repeating is idempotent and keeps `since`.
    const repeat = must(
      await setSessionHandoff(descriptor, "handed_off", { paneId: "w1-7", sessionId: "succ-1", handoffId: "h-1" }),
    );
    assert.equal(repeat.data.handoff?.since, since);

    const [written] = (await host.emit("tool_result", {
      toolName: "write",
      input: { path: "x" },
      content: [{ type: "text", text: "wrote x" }],
    })) as Array<{ content: Array<{ text: string }> }>;
    assert.equal(written!.content[0]!.text, "wrote x");
    assert.match(
      written!.content[1]!.text,
      /handed off to w1-7\. Answer questions only; the successor owns the work now\./,
    );

    // Handed-off sessions still answer asks.
    assert.equal(must(await askSession(descriptor, "status?", { timeoutMs: 5000 })).answer, "an answer");

    const back = must(await setSessionHandoff(descriptor, "active"));
    assert.deepEqual(back.data.handoff, { state: "active", successor: null, since: null });
    assert.deepEqual(
      await host.emit("tool_result", { toolName: "write", input: {}, content: [{ type: "text", text: "w" }] }),
      [undefined],
    );
    assert.deepEqual(
      await requestSession(descriptor, { version: 1, op: "handoff", messageId, state: "nope" } as never),
      {
        version: 1,
        ok: false,
        error: "invalid_state",
      },
    );
  } finally {
    await control.close();
  }
});
