import assert from "node:assert/strict";
import test from "node:test";
import { RuntimeLoadError, importRuntimeModule } from "../../src/runtime/host/loader.ts";

test("native runtime imports preserve generation identity and reject unsupported APIs", async () => {
  const entry = "src/runtime/host/runtimeEntry.ts";
  const first = await importRuntimeModule(process.cwd(), entry, 1, undefined, true);
  const second = await importRuntimeModule(process.cwd(), entry, 2, undefined, true);
  assert.notEqual(first.createRuntime, second.createRuntime);
  assert.equal(first.runtimeApi, second.runtimeApi);
  await assert.rejects(
    importRuntimeModule(process.cwd(), entry, 3, [], true),
    (error: unknown) => error instanceof RuntimeLoadError && error.stage === "api",
  );
});
