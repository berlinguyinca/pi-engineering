/**
 * Pi resolves `enabledModels` once at startup; `/model-refresh` adds models to
 * models.json afterwards. The running session's scope has to follow, or the new
 * models are invisible to `/model`, cycling and the picker until a restart.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import type { ScopedModel } from "@earendil-works/pi-coding-agent";
import { resyncScopedModels, scopeReached } from "../../src/models/scopeResync.ts";

type ScopeModel = ScopedModel["model"];

const model = (provider: string, id: string): ScopeModel => ({ provider, id }) as ScopeModel;
const keys = (scoped: readonly ScopedModel[]) => scoped.map((s) => `${s.model.provider}/${s.model.id}`);

test("a model added by refresh enters the scope, in place", () => {
  const scoped: ScopedModel[] = [{ model: model("metabolomics", "qwen3.8-flash") }];
  const alias = scoped;
  const result = resyncScopedModels(
    scoped,
    ["metabolomics/*"],
    [model("metabolomics", "qwen3.8-flash"), model("metabolomics", "qwen4"), model("other", "x")],
  );
  assert.deepEqual(result.added, ["metabolomics/qwen4"]);
  assert.deepEqual(result.removed, []);
  assert.equal(alias, scoped, "the session's own array is updated, not replaced");
  assert.deepEqual(keys(scoped), ["metabolomics/qwen3.8-flash", "metabolomics/qwen4"]);
});

test("a pruned model leaves the scope and an exact id still resolves", () => {
  const scoped: ScopedModel[] = [{ model: model("metabolomics", "old") }, { model: model("metabolomics", "qwen4") }];
  const result = resyncScopedModels(scoped, ["metabolomics/*"], [model("metabolomics", "qwen4")]);
  assert.deepEqual(result.removed, ["metabolomics/old"]);
  assert.deepEqual(keys(scoped), ["metabolomics/qwen4"]);
});

test("thinking levels survive, and a pattern suffix sets one", () => {
  const scoped: ScopedModel[] = [{ model: model("p", "a"), thinkingLevel: "high" }];
  resyncScopedModels(scoped, ["p/a", "p/b:low"], [model("p", "a"), model("p", "b")]);
  assert.deepEqual(
    scoped.map((s) => s.thinkingLevel),
    ["high", "low"],
  );
});

test("patterns that match nothing are reported", () => {
  const scoped: ScopedModel[] = [{ model: model("p", "a") }];
  const result = resyncScopedModels(scoped, ["p/*", "gone/qwen9"], [model("p", "a")]);
  assert.deepEqual(result.unmatched, ["gone/qwen9"]);
  assert.deepEqual(keys(scoped), ["p/a"]);
});

test("an unscoped session stays unscoped, and an empty resolution keeps the old scope", () => {
  const unscoped: ScopedModel[] = [];
  resyncScopedModels(unscoped, ["p/*"], [model("p", "a")]);
  assert.deepEqual(unscoped, []);

  const scoped: ScopedModel[] = [{ model: model("p", "a") }];
  const result = resyncScopedModels(scoped, ["gone/*"], [model("p", "b")]);
  assert.deepEqual(keys(scoped), ["p/a"]);
  assert.deepEqual(result.unmatched, ["gone/*"]);
});

test("a frozen scope is reported as not applied rather than throwing", () => {
  const scoped = Object.freeze([{ model: model("p", "a") }]) as readonly ScopedModel[];
  const result = resyncScopedModels(scoped, ["p/*"], [model("p", "a"), model("p", "b")]);
  assert.equal(result.applied, false);
});

test("a removals-only resync on a copied scope is not reported as reached", () => {
  const session: ScopedModel[] = [{ model: model("p", "old") }, { model: model("p", "a") }];
  // Pi hands out a fresh copy on each access: the splice never reaches `session`.
  const copy = [...session];
  const result = resyncScopedModels(copy, ["p/*"], [model("p", "a")]);
  assert.deepEqual(result.added, []);
  assert.deepEqual(result.removed, ["p/old"]);
  assert.equal(scopeReached(session, result), false);
  assert.equal(scopeReached(copy, result), true);
});

test("a no-op resync counts as reached", () => {
  const scoped: ScopedModel[] = [{ model: model("p", "a") }];
  assert.equal(scopeReached(scoped, resyncScopedModels(scoped, undefined, [])), true);
});
