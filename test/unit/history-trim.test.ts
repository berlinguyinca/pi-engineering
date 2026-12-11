import assert from "node:assert/strict";
import { test } from "node:test";
import { elideMessage, elideText, keepWindowStart, trimHistory } from "../../src/context/historyTrim.ts";
import {
  DEFAULT_HISTORY_TRIM_CONFIG,
  type HistoryTrimConfig,
  resolveHistoryTrimConfig,
} from "../../src/context/historyTrimConfig.ts";

const cfg = (over: Partial<HistoryTrimConfig> = {}): HistoryTrimConfig => ({
  ...DEFAULT_HISTORY_TRIM_CONFIG,
  keepToolResults: 2,
  minResultChars: 100,
  minArgChars: 100,
  headChars: 10,
  tailChars: 10,
  stepChars: 1000,
  ...over,
});

let seq = 0;
const call = (name: string, args: Record<string, unknown>) => {
  const id = `c${++seq}`;
  return {
    assistant: {
      role: "assistant",
      content: [
        { type: "text", text: "ok" },
        { type: "toolCall", id, name, arguments: args },
      ],
    },
    id,
  };
};
const result = (id: string, text: string, isError = false) => ({
  role: "toolResult",
  toolCallId: id,
  toolName: "bash",
  content: [{ type: "text", text }],
  isError,
});
/** One tool round trip: assistant call + result. */
const turn = (name: string, args: Record<string, unknown>, text: string, isError = false) => {
  const c = call(name, args);
  return [c.assistant, result(c.id, text, isError)];
};
const text = (m: any) => m.content[0].text as string;
const arg = (m: any) => m.content[1].arguments;

test("elideText keeps head and tail and states the elided count", () => {
  const s = `${"H".repeat(10)}${"m".repeat(5000)}${"T".repeat(10)}`;
  const out = elideText(s, 10, 10, 100) as string;
  assert.equal(out.startsWith("H".repeat(10)), true);
  assert.equal(out.endsWith("T".repeat(10)), true);
  assert.match(out, /\[\.\.\. elided by pi-engineering: 5,000 chars \.\.\.\]/);
  assert.equal(elideText("short", 10, 10, 100), undefined);
  // A result barely over the limit is left alone when the marker would not shrink it.
  assert.equal(elideText("x".repeat(101), 45, 45, 100), undefined);
});

test("elideText never splits a surrogate pair", () => {
  const s = `${"😀".repeat(100)}`;
  const out = elideText(s, 5, 5, 10) as string;
  assert.equal(/[\ud800-\udbff](?![\udc00-\udfff])/.test(out), false);
  assert.equal(/(?<![\ud800-\udbff])[\udc00-\udfff]/.test(out), false);
});

test("write: content is replaced by a placeholder naming the path; other args stay", () => {
  const { assistant } = call("write", { path: "src/x.ts", content: "a".repeat(12345) });
  const out = elideMessage(assistant, cfg()) as any;
  assert.deepEqual(arg(out), {
    path: "src/x.ts",
    content: "[elided by pi-engineering: 12,345 chars written to src/x.ts — read the file if you need it]",
  });
  assert.equal(out.content[1].name, "write");
  assert.equal(out.content[1].id, (assistant.content[1] as any).id);
  assert.equal(JSON.parse(JSON.stringify(arg(out))).path, "src/x.ts");
});

test("edit: oldText/newText elided at top level and inside edits[]; small ones stay", () => {
  const { assistant } = call("edit", {
    path: "a.ts",
    edits: [
      { oldText: "o".repeat(500), newText: "n".repeat(600) },
      { oldText: "tiny", newText: "small" },
    ],
  });
  const out = elideMessage(assistant, cfg()) as any;
  const edits = arg(out).edits;
  assert.match(edits[0].oldText, /500 chars of oldText edited in a\.ts/);
  assert.match(edits[0].newText, /600 chars of newText edited in a\.ts/);
  assert.deepEqual(edits[1], { oldText: "tiny", newText: "small" });
  assert.equal(arg(out).path, "a.ts");
  const legacy = elideMessage(
    call("edit", { path: "b.ts", oldText: "o".repeat(300), newText: "x" }).assistant,
    cfg(),
  ) as any;
  assert.match(arg(legacy).oldText, /300 chars of oldText/);
  assert.equal(arg(legacy).newText, "x");
});

test("codemode: large code elided; bash command and read args untouched", () => {
  const out = elideMessage(call("codemode", { code: "c".repeat(900) }).assistant, cfg()) as any;
  assert.match(arg(out).code, /\[elided by pi-engineering: 900 chars of code executed/);
  const bash = call("bash", { command: "b".repeat(900) }).assistant;
  assert.equal(elideMessage(bash, cfg()), bash);
});

test("toolResult: long text of any tool is head/tail elided; error results keep a doubled head", () => {
  const body = `${"A".repeat(30)}${"z".repeat(3000)}${"B".repeat(30)}`;
  const ok = elideMessage(result("x", body), cfg()) as any;
  assert.equal(
    text(ok),
    `${"A".repeat(10)}\n[... elided by pi-engineering: ${(3060 - 20).toLocaleString("en-US")} chars ...]\n${"B".repeat(10)}`,
  );
  const err = elideMessage(result("x", body, true), cfg()) as any;
  assert.equal(text(err).startsWith("A".repeat(20)), true);
  assert.equal(err.isError, true);
});

test("images, user, system, custom and summary messages are never touched", () => {
  const big = "q".repeat(5000);
  const image = {
    role: "toolResult",
    toolName: "read",
    content: [{ type: "image", data: big, mimeType: "image/png" }],
  };
  assert.equal(elideMessage(image, cfg()), image);
  for (const role of ["user", "system", "custom", "compactionSummary", "branchSummary"]) {
    const m = { role, content: [{ type: "text", text: big }] };
    assert.equal(elideMessage(m, cfg()), m);
  }
  const strUser = { role: "user", content: big };
  assert.equal(elideMessage(strUser, cfg()), strUser);
});

test("keep window: last N tool results and their assistant message are protected", () => {
  const msgs = [
    { role: "user", content: "go" },
    ...turn("bash", {}, "1"),
    ...turn("bash", {}, "2"),
    ...turn("bash", {}, "3"),
    ...turn("bash", {}, "4"),
  ];
  // keep 2 -> window starts at the assistant message of the 3rd round trip (index 5).
  assert.equal(keepWindowStart(msgs, cfg({ keepToolResults: 2 })), 5);
  assert.equal(keepWindowStart(msgs, cfg({ keepToolResults: 4 })), 1);
  assert.equal(keepWindowStart(msgs, cfg({ keepToolResults: 5 })), 0);
  // Parallel results of one assistant message stay together.
  const c1 = call("bash", {});
  const par = [c1.assistant, result(c1.id, "a"), result(c1.id, "b"), ...turn("bash", {}, "c")];
  assert.equal(keepWindowStart(par, cfg({ keepToolResults: 2 })), 0);
  assert.equal(keepWindowStart(par, cfg({ keepToolResults: 1 })), 3);
  // Optional user-turn window reaches back further when that is older.
  const withUsers = [
    { role: "user", content: "u1" },
    ...turn("bash", {}, "1"),
    { role: "user", content: "u2" },
    ...turn("bash", {}, "2"),
    ...turn("bash", {}, "3"),
  ];
  assert.equal(keepWindowStart(withUsers, cfg({ keepToolResults: 1, keepUserTurns: 2 })), 0);
  assert.equal(keepWindowStart(withUsers, cfg({ keepToolResults: 1, keepUserTurns: 1 })), 3);
});

const big = (n: number) => "d".repeat(n);
/** `n` round trips of a 600-char write plus a 600-char bash result (each saves ~1100 chars). */
function conversation(n: number, extra: Partial<HistoryTrimConfig> = {}) {
  const msgs: any[] = [
    { role: "system", content: "SYS" },
    { role: "user", content: "task" },
  ];
  for (let i = 0; i < n; i++) {
    msgs.push(...turn("write", { path: `f${i}.ts`, content: big(600) }, big(600)));
  }
  return { msgs: msgs.filter((m) => m.role !== "system"), config: cfg(extra) };
}

test("nothing is elided before enough savings accumulate; then everything older than the window is", () => {
  const small = conversation(1);
  assert.equal(trimHistory(small.msgs, small.config).messages, small.msgs); // same array
  const c = conversation(12);
  const r = trimHistory(c.msgs, c.config);
  assert.ok(r.boundary > 0 && r.boundary <= keepWindowStart(c.msgs, c.config));
  assert.ok(r.savedChars >= c.config.stepChars);
  // Inside the window: untouched (same object).
  for (let i = r.boundary; i < c.msgs.length; i++) assert.equal(r.messages[i], c.msgs[i]);
  // Before the boundary: elided.
  assert.match(arg(r.messages[1]).content, /^\[elided by pi-engineering/);
  assert.match(text(r.messages[2]), /elided by pi-engineering/);
});

test("stepped boundary: consecutive requests share an identical transformed prefix except at step jumps", () => {
  const all = conversation(60).msgs;
  const config = cfg({ stepChars: 8000 }); // ~7 round trips per step
  const outs: string[][] = [];
  const boundaries: number[] = [];
  for (let n = 2; n <= all.length; n += 2) {
    // A request is made after each tool result (even prefix lengths).
    const r = trimHistory(all.slice(0, n), config);
    outs.push(r.messages.map((m) => JSON.stringify(m)));
    boundaries.push(r.boundary);
  }
  let jumps = 0;
  for (let i = 1; i < outs.length; i++) {
    const prev = outs[i - 1] as string[];
    const cur = outs[i] as string[];
    if (boundaries[i] === boundaries[i - 1]) {
      // Same boundary: everything the previous request sent is a byte-identical prefix.
      assert.deepEqual(cur.slice(0, prev.length), prev, `request ${i} changed an earlier byte without a step`);
    } else {
      jumps++;
      assert.ok((boundaries[i] as number) > (boundaries[i - 1] as number), "boundary only moves forward");
      // Everything before the OLD boundary is still identical.
      const old = boundaries[i - 1] as number;
      assert.deepEqual(cur.slice(0, old), prev.slice(0, old));
    }
  }
  // Steps are rare compared with requests (the whole point), but happen.
  assert.ok(jumps >= 2, `expected several steps, got ${jumps}`);
  assert.ok(jumps < outs.length / 4, `boundary moved ${jumps} times in ${outs.length} requests`);
});

test("a larger step size means fewer boundary moves", () => {
  const all = conversation(80).msgs;
  const count = (stepChars: number) => {
    let moves = 0;
    let last = 0;
    for (let n = 2; n <= all.length; n += 2) {
      const b = trimHistory(all.slice(0, n), cfg({ stepChars })).boundary;
      if (b !== last) moves++;
      last = b;
    }
    return moves;
  };
  assert.ok(count(2000) > count(8000));
  assert.ok(count(8000) > 0);
});

test("deterministic and idempotent; never mutates its input", () => {
  const { msgs, config } = conversation(20);
  const frozen = JSON.stringify(msgs);
  const deep = (o: unknown): void => {
    if (o && typeof o === "object") {
      Object.freeze(o);
      for (const v of Object.values(o)) deep(v);
    }
  };
  deep(msgs);
  const a = trimHistory(msgs, config);
  const b = trimHistory(msgs, config);
  assert.equal(JSON.stringify(a.messages), JSON.stringify(b.messages));
  assert.equal(JSON.stringify(msgs), frozen);
  // Trimming trimmed history again changes nothing further.
  const again = trimHistory(a.messages, config);
  assert.equal(JSON.stringify(again.messages), JSON.stringify(a.messages));
});

test("disabled config returns the input untouched", () => {
  const { msgs, config } = conversation(20);
  const r = trimHistory(msgs, { ...config, enabled: false });
  assert.equal(r.messages, msgs);
  assert.equal(r.boundary, 0);
});

test("malformed messages never throw", () => {
  const weird: any[] = [
    null,
    undefined,
    42,
    "str",
    [],
    {},
    { role: "assistant" },
    { role: "assistant", content: "text" },
    {
      role: "assistant",
      content: [
        null,
        1,
        { type: "toolCall" },
        { type: "toolCall", name: "write", arguments: null },
        { type: "toolCall", name: "write", arguments: { content: 5 } },
      ],
    },
    { role: "toolResult", content: [null, { type: "text" }, { type: "text", text: 5 }] },
    { role: "toolResult", content: {} },
    { role: "toolResult", content: [{ type: "text", text: big(5000) }], isError: "yes" },
  ];
  const withCycle: any = { role: "assistant", content: [{ type: "toolCall", name: "write", id: "z", arguments: {} }] };
  withCycle.content[0].arguments.self = withCycle.content[0].arguments;
  weird.push(withCycle);
  for (let i = 0; i < 30; i++) weird.push(...turn("write", { path: "p", content: big(600) }, big(600)));
  assert.doesNotThrow(() => trimHistory(weird, cfg()));
  assert.doesNotThrow(() => trimHistory(null as never, cfg()));
  assert.doesNotThrow(() => trimHistory({} as never, cfg()));
  for (const m of weird) assert.doesNotThrow(() => elideMessage(m, cfg()));
  const r = trimHistory(weird, cfg());
  assert.ok(r.boundary > 0, "well-formed messages after the junk are still trimmed");
});

test("config: defaults, env overrides and invalid values", () => {
  assert.deepEqual(resolveHistoryTrimConfig({}), DEFAULT_HISTORY_TRIM_CONFIG);
  assert.equal(DEFAULT_HISTORY_TRIM_CONFIG.enabled, true);
  assert.equal(resolveHistoryTrimConfig({ PI_HISTORY_TRIM_ENABLED: "0" }).enabled, false);
  assert.equal(resolveHistoryTrimConfig({ PI_HISTORY_TRIM_ENABLED: "off" }).enabled, false);
  assert.equal(resolveHistoryTrimConfig({ PI_HISTORY_TRIM_ENABLED: "garbage" }).enabled, true);
  const c = resolveHistoryTrimConfig({
    PI_HISTORY_TRIM_KEEP_TOOL_RESULTS: "3",
    PI_HISTORY_TRIM_KEEP_USER_TURNS: "2",
    PI_HISTORY_TRIM_MIN_RESULT_CHARS: "500",
    PI_HISTORY_TRIM_MIN_ARG_CHARS: "400",
    PI_HISTORY_TRIM_STEP_CHARS: "9000",
    PI_HISTORY_TRIM_HEAD_CHARS: "100",
    PI_HISTORY_TRIM_TAIL_CHARS: "0",
  });
  assert.deepEqual(c, {
    enabled: true,
    keepToolResults: 3,
    keepUserTurns: 2,
    minResultChars: 500,
    minArgChars: 400,
    stepChars: 9000,
    headChars: 100,
    tailChars: 0,
  });
  const bad = resolveHistoryTrimConfig({
    PI_HISTORY_TRIM_KEEP_TOOL_RESULTS: "0",
    PI_HISTORY_TRIM_STEP_CHARS: "abc",
    PI_HISTORY_TRIM_HEAD_CHARS: "-1",
  });
  assert.equal(bad.keepToolResults, DEFAULT_HISTORY_TRIM_CONFIG.keepToolResults);
  assert.equal(bad.stepChars, DEFAULT_HISTORY_TRIM_CONFIG.stepChars);
  assert.equal(bad.headChars, DEFAULT_HISTORY_TRIM_CONFIG.headChars);
});
