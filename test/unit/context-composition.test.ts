import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  CompositionLedger,
  cacheHitRate,
  calibrate,
  categoryLabel,
  composeRequest,
  promptTokensOf,
  rebuildLedger,
  toMeterStatus,
  topConsumers,
} from "../../src/context/composition.ts";
import { formatCompositionReport } from "../../src/context/compositionReport.ts";

/**
 * Fixture: the first 24 requests of a real pi session (qwen4, openai-completions),
 * sanitized — every string replaced by same-length filler, structure, tool names,
 * and usage numbers kept. Known answers below were computed by an independent
 * implementation (python, from the fixture file), not by the code under test.
 */
const entries = readFileSync(new URL("../fixtures/session-composition.jsonl", import.meta.url), "utf8")
  .split("\n")
  .filter(Boolean)
  .map((l) => JSON.parse(l) as { type: string; message?: { role: string; usage?: Record<string, number> } });

const messages = entries.filter((e) => e.type === "message").map((e) => e.message!);
const lastAssistant = messages.map((m) => m.role).lastIndexOf("assistant");
const lastRequest = messages.slice(0, lastAssistant);
const LAST_PROMPT_TOKENS = 32_537;

const EXPECTED_CHARS: Record<string, number> = {
  "args:bash": 1885,
  "args:read": 1860,
  "assistant:text": 379,
  "result:bash": 46_715,
  "result:read": 16_617,
  "system:cwd": 30,
  "system:docs": 1356,
  "system:mcp_servers": 164,
  "system:preamble": 126,
  "system:project_context": 3906,
  "system:rules": 726,
  "system:skills": 2744,
  "system:tools": 324,
  "tool:artifact_read": 574,
  "tool:bash": 648,
  "tool:codemode": 1577,
  "tool:edit": 1200,
  "tool:ledger_claim": 1110,
  "tool:ledger_evidence": 1462,
  "tool:ledger_read": 572,
  "tool:mission": 1671,
  "tool:read": 772,
  "tool:repo_search": 344,
  "tool:symbol": 425,
  "tool:tests_for": 288,
  "tool:write": 452,
  user: 27_249,
};

test("A5: composeRequest attributes every category of a real session request exactly", () => {
  const c = composeRequest(lastRequest);
  assert.deepEqual(c.chars, EXPECTED_CHARS);
  assert.equal(c.totalChars, 115_176);
  assert.equal(c.declaredTools.length, 13);
});

test("A6: calibrated tokens sum to the provider-reported prompt size", () => {
  const c = composeRequest(lastRequest);
  const cal = calibrate(c, LAST_PROMPT_TOKENS);
  assert.equal(cal.estimated, false);
  assert.ok(Math.abs(cal.totalTokens - LAST_PROMPT_TOKENS) < 1e-6, `sum ${cal.totalTokens}`);
  // chars * reported / total, for known categories (independent arithmetic)
  assert.ok(Math.abs(cal.tokens["result:bash"]! - (46_715 * LAST_PROMPT_TOKENS) / 115_176) < 1e-6);
  assert.ok(Math.abs(cal.tokens["system:project_context"]! - 1103.4) < 0.1, "AGENTS.md ~1.1k tokens");
  assert.ok(Math.abs(cal.tokens["tool:mission"]! - 472.054) < 0.01);
});

test("A6: before a response the numbers are 4 chars/token estimates", () => {
  const cal = calibrate(composeRequest(lastRequest));
  assert.equal(cal.estimated, true);
  assert.equal(cal.charsPerToken, 4);
  assert.equal(cal.totalTokens, 115_176 / 4);
  assert.equal(calibrate(composeRequest(lastRequest), 0).estimated, true, "zero reported tokens is no report");
});

test("A3: cache hit rate is cacheRead / (input + cacheRead + cacheWrite)", () => {
  assert.equal(cacheHitRate({ input: 5538, cacheRead: 0, cacheWrite: 0 }), 0);
  assert.equal(cacheHitRate({ input: 250, cacheRead: 750, cacheWrite: 0 }), 0.75);
  assert.equal(cacheHitRate({ input: 100, cacheRead: 600, cacheWrite: 300 }), 0.6);
  assert.equal(cacheHitRate({ input: 0, cacheRead: 0, cacheWrite: 0 }), undefined);
  assert.equal(cacheHitRate(undefined), undefined);
  assert.equal(promptTokensOf({ input: 100, cacheRead: 600, cacheWrite: 300 }), 1000);
});

test("A7: the ledger rebuilt from the real session accumulates burn, cache and unused tools", () => {
  const ledger = rebuildLedger(entries);
  const snap = ledger.snapshot();
  assert.equal(snap.requests, 23, "24 assistant messages, one with no usage (aborted) is not counted");
  assert.ok(Math.abs(snap.burnTotal - 473_731) < 1e-3, "burn sums to total prompt tokens re-sent");
  assert.ok(Math.abs(snap.burn["result:bash"]! - 124_931.725) < 0.01);
  assert.ok(Math.abs(snap.burn.user! - 172_816.919) < 0.01);
  assert.ok(Math.abs(snap.burn["system:skills"]! - 17_402.827) < 0.01);
  assert.equal(snap.cache.cacheReadTokens, 0);
  assert.equal(snap.cache.promptTokens, 473_731);
  assert.equal(snap.cache.last, 0);
  assert.equal(snap.cache.session, 0);
  assert.deepEqual(snap.tools.called, ["bash", "read"]);
  assert.deepEqual(snap.tools.unused.map((u) => u.name).sort(), [
    "artifact_read",
    "codemode",
    "edit",
    "ledger_claim",
    "ledger_evidence",
    "ledger_read",
    "mission",
    "repo_search",
    "symbol",
    "tests_for",
    "write",
  ]);
  assert.ok(Math.abs(snap.tools.unusedTokensPerRequest - 2733.168) < 0.01);
  assert.equal(snap.tools.unused[0]!.name, "mission", "largest unused declaration first");
  assert.equal(snap.current?.estimated, false);
});

test("A4: top consumers group tool declarations and name the biggest categories", () => {
  const cal = calibrate(composeRequest(lastRequest), LAST_PROMPT_TOKENS);
  const top = topConsumers(cal, 3);
  assert.deepEqual(
    top.map((t) => t.label),
    ["bash out", "user", "read out"],
  );
  assert.ok(Math.abs(top[0]!.pct - (46_715 / 115_176) * 100) < 1e-6);
  const all = topConsumers(cal, 20);
  const tools = all.find((t) => t.label === "tools")!;
  // 13 declarations + the prose tool list, grouped
  assert.ok(Math.abs(tools.tokens - ((11_095 + 324) * LAST_PROMPT_TOKENS) / 115_176) < 0.01);
  const status = toMeterStatus(rebuildLedger(entries).snapshot());
  assert.equal(status.requests, 23);
  assert.equal(status.cacheLastPct, 0);
  assert.equal(status.top[0]!.label, "bash out");
  assert.equal(status.estimated, false);
});

test("labels: short human names", () => {
  assert.equal(categoryLabel("args:write"), "write args");
  assert.equal(categoryLabel("result:bash"), "bash out");
  assert.equal(categoryLabel("system:project_context"), "AGENTS.md");
  assert.equal(categoryLabel("system:skills"), "skills");
  assert.equal(categoryLabel("tool:read"), "tool read");
  assert.equal(categoryLabel("assistant:thinking"), "thinking");
  assert.equal(categoryLabel("assistant:text"), "replies");
  assert.equal(categoryLabel("summary"), "summary");
});

// ─── semantics on small hand-built sessions ───────────────────────────────

const sys = (sections: Record<string, string | null>, extra: Record<string, unknown> = {}) => ({
  role: "system",
  content: "",
  sections,
  ...extra,
});
const tool = (name: string) => ({ name, description: `${name} tool`, parameters: { type: "object" } });

test("system messages patch sections by name and tools by name, in order", () => {
  const c = composeRequest([
    sys({ rules: "aaaa", skills: "bbbbbb" }, { toolsAdded: [tool("read"), tool("write")] }),
    { role: "user", content: [{ type: "text", text: "hi" }] },
    sys({ skills: null, docs: "cc" }, { toolsRemoved: [{ name: "write" }] }),
  ]);
  assert.equal(c.chars["system:rules"], 4);
  assert.equal(c.chars["system:docs"], 2);
  assert.equal(c.chars["system:skills"], undefined, "null removes a section");
  assert.equal(c.chars["tool:write"], undefined, "toolsRemoved drops the declaration");
  assert.deepEqual(c.declaredTools, ["read"]);
  assert.equal(c.chars["tool:read"], JSON.stringify(tool("read")).length);
  assert.equal(c.chars.user, 2);
});

test("history categories: thinking, args per tool, results per tool, summaries, custom", () => {
  const c = composeRequest([
    { role: "user", content: "question" },
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "hmm" },
        { type: "text", text: "ok" },
        { type: "toolCall", id: "1", name: "write", arguments: { path: "a", content: "xyz" } },
      ],
    },
    { role: "toolResult", toolName: "write", content: [{ type: "text", text: "done" }] },
    { role: "compactionSummary", summary: "sum" },
    { role: "branchSummary", summary: "br" },
    {
      role: "user",
      content: [{ type: "text", text: "The conversation history before this point was compacted into" }],
    },
    { role: "custom", content: "note" },
    { role: "bashExecution", command: "ls", output: "abc" },
  ]);
  assert.equal(c.chars.user, 8);
  assert.equal(c.chars["assistant:thinking"], 3);
  assert.equal(c.chars["assistant:text"], 2);
  assert.equal(c.chars["args:write"], "write".length + JSON.stringify({ path: "a", content: "xyz" }).length);
  assert.equal(c.chars["result:write"], 4);
  assert.equal(c.chars.summary, 3 + 2 + 61);
  assert.equal(c.chars.custom, 4);
  assert.equal(c.chars["result:bash"], 5);
});

test("malformed input never throws and contributes nothing", () => {
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  const junk: unknown[] = [
    null,
    undefined,
    1,
    "x",
    [],
    {},
    { role: "assistant", content: null },
    { role: "assistant", content: [null, 3, { type: "toolCall" }, { type: "toolCall", name: 5, arguments: circular }] },
    { role: "toolResult" },
    { role: "toolResult", toolName: 7, content: { text: 1 } },
    { role: "system", sections: 5, toolsAdded: [null, { name: 5 }, { name: "ok", parameters: circular }] },
    { role: "system", sections: { a: 1, b: null }, toolsRemoved: "nope" },
    { role: "user", content: [null, { text: 5 }] },
  ];
  for (const input of [null, undefined, 5, "str", {}, junk]) {
    assert.doesNotThrow(() => composeRequest(input));
  }
  const ledger = new CompositionLedger();
  assert.doesNotThrow(() => ledger.observeRequest(junk));
  assert.doesNotThrow(() => ledger.observeResponse({ input: "x" } as never, null));
  assert.doesNotThrow(() => ledger.observeResponse(undefined));
  assert.doesNotThrow(() => ledger.snapshot());
  assert.doesNotThrow(() =>
    rebuildLedger([
      null,
      1,
      { type: "message" },
      { type: "compaction" },
      { type: "message", message: { role: "assistant", usage: {} } },
    ]),
  );
  assert.doesNotThrow(() => rebuildLedger("not an array"));
  assert.doesNotThrow(() => calibrate(composeRequest(junk), Number.NaN));
  assert.doesNotThrow(() => formatCompositionReport(new CompositionLedger().snapshot()));
});

test("the ledger counts a request only once its response reports a prompt size", () => {
  const ledger = new CompositionLedger();
  const request = [sys({ rules: "x".repeat(400) }), { role: "user", content: "y".repeat(400) }];
  ledger.observeRequest(request);
  let snap = ledger.snapshot();
  assert.equal(snap.requests, 0);
  assert.equal(snap.current?.estimated, true, "in flight: estimate");
  assert.equal(snap.current?.totalTokens, 200);
  assert.equal(snap.cache.last, undefined, "no response: no cache figure");
  ledger.observeResponse({ input: 250, cacheRead: 750, cacheWrite: 0, output: 5 });
  snap = ledger.snapshot();
  assert.equal(snap.requests, 1);
  assert.equal(snap.current?.estimated, false);
  assert.equal(snap.current?.totalTokens, 1000);
  assert.equal(snap.cache.last, 0.75);
  // an aborted response (no usage) leaves the ledger alone
  ledger.observeRequest(request);
  ledger.observeResponse({ input: 0, cacheRead: 0, cacheWrite: 0 });
  assert.equal(ledger.snapshot().requests, 1);
  // second request: session rate is token-weighted
  ledger.observeRequest(request);
  ledger.observeResponse({ input: 1000, cacheRead: 0, cacheWrite: 0 });
  snap = ledger.snapshot();
  assert.equal(snap.cache.last, 0);
  assert.equal(snap.cache.session, 750 / 2000);
  assert.equal(snap.burn["system:rules"], 500 + 1000 / 2);
});

test("observing a request never mutates the messages", () => {
  const before = JSON.parse(JSON.stringify(lastRequest));
  const input = JSON.parse(JSON.stringify(lastRequest));
  const ledger = new CompositionLedger();
  ledger.observeRequest(input);
  ledger.observeResponse({ input: 1000 }, input.at(-1));
  assert.deepEqual(input, before);
});

test("rebuild replays compaction: the summary replaces dropped history and the new system message wins", () => {
  const usage = (n: number) => ({ input: n, output: 1, cacheRead: 0, cacheWrite: 0 });
  const branch = [
    { type: "message", id: "s", message: sys({ rules: "r".repeat(100) }, { toolsAdded: [tool("read")] }) },
    { type: "message", id: "u1", message: { role: "user", content: "a".repeat(4000) } },
    {
      type: "message",
      id: "a1",
      message: { role: "assistant", content: [{ type: "text", text: "ok" }], usage: usage(1100) },
    },
    { type: "message", id: "u2", message: { role: "user", content: "b".repeat(80) } },
    {
      type: "compaction",
      id: "c1",
      summary: "s".repeat(200),
      firstKeptEntryId: "u2",
      systemMessage: sys({ rules: "r".repeat(100) }, { toolsAdded: [tool("read")] }),
    },
    {
      type: "message",
      id: "a2",
      message: { role: "assistant", content: [{ type: "text", text: "ok" }], usage: usage(300) },
    },
  ];
  const ledger = rebuildLedger(branch);
  const snap = ledger.snapshot();
  assert.equal(snap.requests, 2);
  const second = snap.current!;
  assert.equal(second.estimated, false);
  assert.ok(second.tokens.summary! > 0, "summary present after compaction");
  assert.ok(second.tokens.user! > 0, "kept user message present");
  assert.ok(second.tokens.user! / second.totalTokens < 0.25, "the 4000-char pre-compaction message is gone");
  assert.ok(Math.abs(second.totalTokens - 300) < 1e-9);
});

test("/context report: tables for current, burn, cache, unused tools", () => {
  const text = formatCompositionReport(rebuildLedger(entries).snapshot()).join("\n");
  assert.match(text, /=== Current request by category ===/);
  assert.match(text, /bash out\s+\S+\s+40\.6%/);
  assert.match(text, /user\s+\S+\s+23\.7%/);
  assert.match(text, /tool declarations: 3,226 tokens \(9\.9%\)/);
  assert.match(text, /=== Session burn: tokens re-sent per category over 23 request\(s\) ===/);
  assert.match(text, /total 473,731 input tokens/);
  assert.match(text, /last request: 0%\s+session: 0%/);
  assert.match(text, /requests: 23/);
  assert.match(text, /11 of 13 declared: mission/);
  assert.match(text, /cost: 2,733 tokens per request/);
  const empty = formatCompositionReport(new CompositionLedger().snapshot()).join("\n");
  assert.match(empty, /no request observed yet/);
  assert.match(empty, /last request: -\s+session: -/);
});
