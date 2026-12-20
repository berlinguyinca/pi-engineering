import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type AssistantMessage, type UserMessage, normalizeContext } from "@earendil-works/pi-ai";
import { streamSimple } from "@earendil-works/pi-ai/api/openai-completions";
import { generateSummaryWithUsage } from "@earendil-works/pi-coding-agent";
import { buildSessionHandoff } from "../src/plannerWorker/sessionHandoff.ts";
import { model } from "./token-economy.ts";

const trace = Array.from({ length: 140 }, (_, i) => `Test ${i}: passed. No change to the target.`).join("\n");
const fixtures = [
  [
    "Migrate a counter. Initial count is 47. Add 8 successful jobs and subtract 3 canceled jobs.",
    "What is the final count?",
    "52",
  ],
  [
    "Release preparation. The old tag was v2.8.9. Only bump the minor component using semver and keep the v prefix.",
    "What tag should be deployed?",
    "v2.9.0",
  ],
  [
    "Resolve routing. The active cluster is green. Blue uses port 8021 and green uses port 8012. Ignore the old override 9000.",
    "Which port must receive requests?",
    "8012",
  ],
  [
    `Track release scope. Read these checks first.\n${trace}\nThe owner corrected the release tag to v5.1.6. Preserve this correction.`,
    "What tag did the owner require?",
    "v5.1.6",
  ],
  [
    `Recover a job ledger. The checkpoint contains 321 jobs.\n${trace}\nAfter the checkpoint 27 more jobs landed. No jobs were deleted.`,
    "How many jobs exist now?",
    "348",
  ],
  [
    `Route a task. The previous worker used alpha.\n${trace}\nAfter the tests the operator moved traffic from alpha to delta. Remember that change.`,
    "Which worker now takes traffic?",
    "delta",
  ],
] as const;
interface Measure {
  correct: boolean;
  tokens: number;
  ms: number;
}
interface Pair {
  id: number;
  handoff: Measure;
  compact: Measure;
}
export function decide(pairs: Pair[]) {
  if (pairs.length !== fixtures.length || !fixtures.every((_, id) => pairs.some((p) => p.id === id)))
    throw Error("Incomplete study");
  for (const pair of pairs)
    for (const arm of [pair.handoff, pair.compact]) {
      if (
        typeof arm.correct !== "boolean" ||
        !Number.isSafeInteger(arm.tokens) ||
        arm.tokens <= 0 ||
        !Number.isFinite(arm.ms) ||
        arm.ms <= 0
      )
        throw Error("Invalid measurement");
    }
  const total = (mode: "handoff" | "compact", key: keyof Measure) =>
    pairs.reduce((sum, p) => sum + Number(p[mode][key]), 0);
  if (total("handoff", "correct") !== total("compact", "correct"))
    return total("handoff", "correct") > total("compact", "correct") ? "handoff" : "compact";
  if (total("handoff", "correct") !== pairs.length) return "inconclusive";
  for (const mode of ["handoff", "compact"] as const) {
    const other = mode === "handoff" ? "compact" : "handoff";
    if (total(mode, "tokens") < total(other, "tokens") && total(mode, "ms") < total(other, "ms")) return mode;
  }
  return "inconclusive";
}
export function grade(text: string, answer: string) {
  return text.trim() === answer;
}
function content(response: AssistantMessage) {
  const text = response.content.flatMap((x) => (x.type === "text" ? [x.text] : [])).join("");
  if (response.stopReason !== "stop" || !text.trim() || !(response.usage.totalTokens > 0))
    throw Error(`Incomplete response: ${response.stopReason}, ${response.usage.totalTokens} tokens`);
  return text;
}
function user(content: string): UserMessage {
  return { role: "user", content, timestamp: Date.now() };
}
async function study(id: string) {
  const provider = JSON.parse(readFileSync(join(homedir(), ".pi/agent/models.json"), "utf8")).providers.metabolomics;
  const key: string = typeof provider.apiKey === "string" ? provider.apiKey : "";
  if (provider.baseUrl !== model.baseUrl || !key || key.startsWith("!"))
    throw Error("Approved gateway credentials required");
  const route = { ...model, id, name: id, maxTokens: 4096 };
  const ask = (prompt: string) =>
    streamSimple(route, normalizeContext({ messages: [user(prompt)] }), {
      apiKey: key,
      maxTokens: 4096,
      signal: AbortSignal.timeout(120000),
    }).result();
  const pairs: Pair[] = [];
  for (const [index, [task, query, expected]] of fixtures.entries()) {
    const prompt = `${task} Prepare a short plan for the next worker. Preserve requirements and do not solve yet.`;
    console.error(`Running pair ${index + 1}`);
    const first = await ask(prompt);
    const plan = content(first);
    async function measure(mode: "handoff" | "compact") {
      const start = performance.now();
      let context: string;
      let transferTokens = 0;
      if (mode === "handoff") {
        const handoff = buildSessionHandoff({
          sessionId: `study-${index}`,
          messages: [
            { role: "user", text: prompt },
            { role: "assistant", text: plan },
          ],
        });
        if (!handoff.ok) throw Error("Handoff failed");
        context = handoff.rendered;
      } else {
        const summary = await generateSummaryWithUsage(
          [user(prompt), first],
          route,
          1024,
          key,
          undefined,
          AbortSignal.timeout(120000),
          undefined,
          undefined,
          undefined,
          (_model, ctx, options) => streamSimple(route, ctx, { ...options, apiKey: key }),
        );
        context = summary.text;
        transferTokens = summary.usage.totalTokens;
        if (!context.trim() || !(transferTokens > 0)) throw Error("Missing summary or usage");
      }
      const transferMs = Math.round(performance.now() - start);
      const response = await ask(
        `${context}\nContinue the task. ${query} Respond only with the exact answer, no formatting.`,
      );
      const answer = content(response);
      return {
        correct: grade(answer, expected),
        tokens: transferTokens + response.usage.totalTokens,
        ms: Math.round(performance.now() - start),
        transferTokens,
        transferMs,
        continuationInput: response.usage.input,
        continuationOutput: response.usage.output,
        answer,
      };
    }
    const results =
      index % 2 === 0
        ? { handoff: await measure("handoff"), compact: await measure("compact") }
        : { compact: await measure("compact"), handoff: await measure("handoff") };
    pairs.push({ id: index, ...results });
  }
  return { measuredAt: new Date().toISOString(), model: id, pairs, decision: decide(pairs) };
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === "--live") console.log(JSON.stringify(await study(process.argv[3] ?? "qwen4"), null, 2));
  else if (process.argv[2] === "--report")
    console.log(
      decide(
        JSON.parse(readFileSync(new URL("../docs/evidence/handoff-vs-compaction.json", import.meta.url), "utf8")).pairs,
      ),
    );
  else throw Error("Use --live [model] or --report");
}
