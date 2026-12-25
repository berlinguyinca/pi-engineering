/**
 * A separate process that runs a goal on a stored session until it is killed:
 *   node goalProcess.ts <project dir> <session dir>
 * Prints the session file once the goal's first turn waits for the model.
 */
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { startGoalSession, text } from "./goalSession.ts";

const [cwd, sessions] = process.argv.slice(2) as [string, string];
const sessionManager = SessionManager.create(cwd, sessions);
const goal = await startGoalSession(
  { agent: (_turn, n) => (n === 1 ? text("hello") : { kind: "hang" }) },
  { cwd, sessionManager },
);
// Pi writes the session file with the first answer.
await goal.session.prompt("hi");
await goal.session.prompt("/goal --max-turns 9 -- it works");
await goal.until("the goal's first turn", () => goal.prompts().length === 2);
process.stdout.write(`${sessionManager.getSessionFile()}\n`);
