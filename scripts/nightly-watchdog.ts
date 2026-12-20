import { inspectNight, pacificDay, recordNight } from "../src/work/nightlyWatchdog.ts";
const [cmd, file, arg, room, ...extra] = process.argv.slice(2);
if (!file || extra.length) throw Error("Expected observe LEDGER RUN ROOM or check LEDGER [YYYY-MM-DD]");
if (cmd === "observe" && arg && room) {
  console.log(JSON.stringify({ event: await recordNight(file, arg, room) }));
} else if (cmd === "check" && room === undefined) {
  const result = await inspectNight(file, arg ?? pacificDay(Date.now()));
  console.log(JSON.stringify(result));
  if (result.status !== "observed") process.exitCode = result.status === "waiting" ? 3 : 2;
} else throw Error("Expected observe LEDGER RUN ROOM or check LEDGER [YYYY-MM-DD]");
