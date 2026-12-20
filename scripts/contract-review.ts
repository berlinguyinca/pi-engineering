import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { disciplinePanel } from "../src/taskDiscipline/panel.ts";
import { missionDecisions, previewReview, requestReview, resolveReview } from "../src/taskDiscipline/review.ts";
const [action, path, id, evidence, customLog] = process.argv.slice(2);
if (!path || !id)
  throw Error(
    "Usage: contract-review.ts panel|list CONTRACT MISSION [LOG] | request CONTRACT DECISION EVIDENCE [LOG] | approve|reject CONTRACT REQUEST DIGEST [LOG]",
  );
const file = resolve(path);
const log = (action === "list" || action === "panel" ? evidence : customLog) ?? join(dirname(file), "decisions.jsonl");
if (action === "panel") {
  const panel = disciplinePanel({ ...process.env, PI_TASK_CONTRACT_FILE: file, PI_TASK_DISCIPLINE_LOG: log });
  console.log(JSON.stringify(panel?.missionId === id ? panel : null));
} else if (action === "list") console.log(JSON.stringify(missionDecisions(log, id)));
else if (action === "request" && evidence) console.log(JSON.stringify(await requestReview(file, log, id, evidence)));
else if ((action === "approve" || action === "reject") && evidence) {
  if (
    !process.stdin.isTTY ||
    !process.stdout.isTTY ||
    process.env.PI_TASK_CONTRACT_FILE ||
    process.env.PI_TASK_DISCIPLINE
  )
    throw Error("Use a separate operator terminal outside the agent session");
  if (!/^[0-9a-f-]{36}$/.test(id) || !/^[0-9a-f]{64}$/.test(evidence)) throw Error("Invalid request identity");
  console.log(JSON.stringify(previewReview(file, log, id, evidence), null, 2).replace(/\p{Cf}/gu, "?"));
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await terminal.question(`Type "${action} ${id}" for the reviewed digest ${evidence}: `);
    if (answer !== `${action} ${id}`) throw Error("Not confirmed");
    await resolveReview(file, log, id, evidence, action === "approve" ? "approved" : "rejected");
  } finally {
    terminal.close();
  }
} else throw Error("Unsupported review command");
