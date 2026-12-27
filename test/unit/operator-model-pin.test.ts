/**
 * Operator model pin (owner report: "After changing the model, we are still
 * using the old model in the mission"). An explicit `/model` switch becomes
 * the session's operator pin; this session's missions adopt it at their next
 * dispatch, persist it, and it wins over static role pins and router ranking —
 * unless the router knows the pinned model cannot serve the role.
 *
 * Routing runs on a real RoleRouter over an in-memory capability registry and a
 * real MissionStore over a JSONL event store.
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import type { ModelRef } from "../../src/lifecycle/types.ts";
import {
  clearOperatorModelPin,
  describeModelChoice,
  onOperatorModelSelect,
  resetSessionModelChoice,
  sessionModelChoice,
} from "../../src/runtime/operatorModelPin.ts";

/** A private scratch directory (never the shared system temp dir itself). */
const SCRATCH = mkdtempSync(join(tmpdir(), "operator-pin-ctx-"));
after(() => rmSync(SCRATCH, { recursive: true, force: true }));
const GLM: ModelRef = { provider: "gw", id: "glm5.3-flash-modality-vision-quant-q6_k_xl" };
const DEEPSEEK: ModelRef = { provider: "gw", id: "deepseek_v4-flash-modality-text-quant-mxfp4" };

describe("operator model pin: session choice", () => {
  it("an operator /model switch pins; restore and our own automatic fallback do not", () => {
    const session = "S-select";
    resetSessionModelChoice(session, GLM);
    assert.equal(onOperatorModelSelect(session, { model: DEEPSEEK, source: "restore" }).action, "ignored");
    assert.equal(onOperatorModelSelect(session, { model: DEEPSEEK, source: "set", automatic: true }).action, "ignored");
    assert.equal(sessionModelChoice(session), undefined);
    const pinned = onOperatorModelSelect(session, { model: DEEPSEEK, source: "set" });
    assert.equal(pinned.action, "pinned");
    assert.equal(describeModelChoice(sessionModelChoice(session)), `model: gw/${DEEPSEEK.id} (operator pin)`);
  });

  it("switching back to the session's starting model clears the pin, as does /engineering-model auto", () => {
    const session = "S-back";
    resetSessionModelChoice(session, GLM);
    onOperatorModelSelect(session, { model: DEEPSEEK, source: "cycle" });
    assert.equal(onOperatorModelSelect(session, { model: GLM, source: "set" }).action, "cleared");
    assert.equal(sessionModelChoice(session)?.kind, "auto");
    onOperatorModelSelect(session, { model: DEEPSEEK, source: "set" });
    clearOperatorModelPin(session);
    assert.match(describeModelChoice(sessionModelChoice(session)), /^model: auto/);
    assert.equal(
      onOperatorModelSelect(session, { model: GLM, source: "set" }).action,
      "ignored",
      "returning to the session's own model after auto does not pin it",
    );
    assert.equal(sessionModelChoice(session)?.kind, "auto");
  });
});
