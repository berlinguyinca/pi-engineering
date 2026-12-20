import { execFileSync } from "node:child_process";
import { expect, test } from "playwright/test";
test("cross-process admission keeps lost work bound and parks the fourth loss", () => {
  const file = test.info().outputPath("admission.jsonl");
  const call = (expr: string) =>
    JSON.parse(
      execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `import {PoolAdmission} from "./src/adapters/poolAdmission.ts";const pool=new PoolAdmission(process.argv[1]);console.log(JSON.stringify(await pool.${expr}));`,
          file,
        ],
        { encoding: "utf8" },
      ),
    );
  call("configure({pi:0,claude:1})");
  call("register({taskId:'review',role:'judge',worktree:process.cwd()})");
  expect(call("claim('review','pi','cross')").reason).toBe("cross-role");
  for (let i = 0; i < 4; i++) {
    const lease = call(`claim("review","claude","agent-${i}")`).entry.lease;
    expect(call(`heartbeat("review","${lease}")`).accepted).toBe(true);
    expect(call(`progress("review","${lease}",1)`).accepted).toBe(true);
    expect(call(`progress("review","${lease}",1)`).reason).toBe("old-progress");
    call(`finish("review","${lease}","lost")`);
  }
  expect(call("list()")[0].status).toBe("blocked");
});
