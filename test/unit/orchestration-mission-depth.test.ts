import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createBashToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  assertRootMissionAllowed,
  childEnv,
  missionDepth,
  missionDepthSpawnHook,
} from "../../src/execution/missionMode.ts";

describe("missionDepth (R-MODE recursion guard)", () => {
  it("is 0 when unset and parses a non-negative integer", () => {
    assert.equal(missionDepth({}), 0);
    assert.equal(missionDepth({ PI_MISSION_DEPTH: "0" }), 0);
    assert.equal(missionDepth({ PI_MISSION_DEPTH: "1" }), 1);
    assert.equal(missionDepth({ PI_MISSION_DEPTH: "3" }), 3);
    assert.equal(missionDepth({ PI_MISSION_DEPTH: " 2 " }), 2);
  });

  it("counts anything malformed as depth 1", () => {
    for (const raw of ["abc", "", "-1", "1.5", "1e2", "0x1", "NaN", "Infinity", "2 3", "--1"]) {
      assert.equal(missionDepth({ PI_MISSION_DEPTH: raw }), 1, JSON.stringify(raw));
    }
  });

  it("counts an integer too large to be safe as malformed", () => {
    assert.equal(missionDepth({ PI_MISSION_DEPTH: "99999999999999999999" }), 1);
  });
});

describe("assertRootMissionAllowed", () => {
  it("allows a root mission", () => {
    assert.doesNotThrow(() => assertRootMissionAllowed({}));
    assert.doesNotThrow(() => assertRootMissionAllowed({ PI_MISSION_DEPTH: "0" }));
  });

  it("throws when PI_MISSION_DEPTH is 1, naming the variable", () => {
    assert.throws(() => assertRootMissionAllowed({ PI_MISSION_DEPTH: "1" }), /PI_MISSION_DEPTH/);
    assert.throws(() => assertRootMissionAllowed({ PI_MISSION_DEPTH: "4" }), /nested|root/i);
  });

  it("throws for a malformed count, as depth 1", () => {
    assert.throws(() => assertRootMissionAllowed({ PI_MISSION_DEPTH: "abc" }), /PI_MISSION_DEPTH/);
  });
});

describe("childEnv", () => {
  it("sets the depth to the parent's plus 1 and keeps the rest", () => {
    assert.deepEqual(childEnv({ PATH: "/bin", HOME: "/h" }), { PATH: "/bin", HOME: "/h", PI_MISSION_DEPTH: "1" });
    assert.equal(childEnv({ PI_MISSION_DEPTH: "1" }).PI_MISSION_DEPTH, "2");
    assert.equal(childEnv({ PI_MISSION_DEPTH: "abc" }).PI_MISSION_DEPTH, "2");
  });

  it("drops undefined values and does not mutate its input", () => {
    const parent = { A: "1", B: undefined, PI_MISSION_DEPTH: "2" };
    const child = childEnv(parent);
    assert.equal(Object.hasOwn(child, "B"), false);
    assert.equal(parent.PI_MISSION_DEPTH, "2");
  });
});

describe("the spawn hook against a real child process", () => {
  it("a bash child sees the parent depth plus 1", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-depth-"));
    const saved = process.env.PI_MISSION_DEPTH;
    try {
      const bash = createBashToolDefinition(dir, { spawnHook: missionDepthSpawnHook });
      for (const [parent, want] of [
        [undefined, "1"],
        ["1", "2"],
        ["abc", "2"],
      ] as const) {
        if (parent === undefined) delete process.env.PI_MISSION_DEPTH;
        else process.env.PI_MISSION_DEPTH = parent;
        const result = await bash.execute(
          "call-1",
          { command: 'printf "depth=%s" "$PI_MISSION_DEPTH"' },
          undefined,
          undefined,
          // The session context is only read to expose session env vars; none is wanted here.
          undefined as unknown as Parameters<typeof bash.execute>[4],
        );
        const text = result.content.map((c) => (c.type === "text" ? c.text : "")).join("");
        assert.match(text, new RegExp(`depth=${want}$`), `parent=${parent}`);
      }
    } finally {
      if (saved === undefined) delete process.env.PI_MISSION_DEPTH;
      else process.env.PI_MISSION_DEPTH = saved;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("missionDepthSpawnHook", () => {
  it("adds only the depth: it does not merge the process env back into the spawn env", () => {
    const saved = process.env.PI_SESSION_ID;
    process.env.PI_SESSION_ID = "leaked-from-process-env";
    try {
      const out = missionDepthSpawnHook({ command: "true", cwd: "/", env: { PATH: "/bin" } });
      assert.deepEqual(out.env, { PATH: "/bin", PI_MISSION_DEPTH: "1" });
      assert.equal(out.command, "true");
    } finally {
      if (saved === undefined) delete process.env.PI_SESSION_ID;
      else process.env.PI_SESSION_ID = saved;
    }
  });
});
