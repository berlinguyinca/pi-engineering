import { runDream } from "../src/blackhole/projectDream.ts";
const [logs, mode, ...rest] = process.argv.slice(2);
if (!logs || (mode !== undefined && mode !== "--now") || rest.length)
  throw Error("Usage: node scripts/project-dream.ts SESSION_DIRECTORY [--now]");
console.log(JSON.stringify(await runDream(process.cwd(), logs, mode === "--now")));
