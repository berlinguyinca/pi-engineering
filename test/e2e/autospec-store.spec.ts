import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { expect, test } from "playwright/test";
test("managed worker cancellation persists across CLI processes", () => {
  const store = test.info().outputPath("external");
  const command = `
 import {openManagedAutoSpec} from "./src/adapters/managedAutoSpec.ts";
 const owner={ownerId:"controller",fencingToken:7};
 const {adapter}=openManagedAutoSpec({owner,repository:process.cwd(),store:process.argv[1]});
 const sub=JSON.parse(process.argv[2]);
 const {externalId:id}=await adapter.submit({...sub,owner});
 if(process.argv[3]==="cancel")await adapter.cancel(id,owner,"test");
 console.log((await adapter.observe(id,owner)).state);
 `;
  const spec = JSON.stringify({
    missionId: "root",
    taskId: "audit",
    request: "review docs",
    baseSha: "HEAD",
    idempotencyKey: "audit-v1",
  });
  for (const [action, state] of [
    ["register", "queued"],
    ["cancel", "cancelled"],
    ["check", "cancelled"],
  ] as const) {
    const p = spawnSync(process.execPath, ["--input-type=module", "-e", command, join(store, "run"), spec, action], {
      encoding: "utf8",
      env: { ...process.env, PI_AUTOSPEC_ENABLED: "true", PI_AUTOSPEC_MANAGED_ENABLED: "true" },
    });
    expect(p.status, p.stderr).toBe(0);
    expect(p.stdout.trim()).toBe(state);
  }
});
