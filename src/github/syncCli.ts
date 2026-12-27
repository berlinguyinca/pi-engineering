/**
 * `pi-engineering github sync [--store <dir>] [--work <id>]`: one {@link githubSync} tick over a repository's ledger.
 * `--store` is the directory that holds `ledger.jsonl`; the default is `.pi-eng` in the current directory.
 * `--mission` is the old name of `--work`.
 *
 * Everything comes from the GLOBAL engineering.yaml: the `github:` block turns the layer on, the `herdr:` block (with
 * `lineage: true`) says where to project. Neither block, nothing happens (no `gh`, no network). The Herdr key is read
 * from its 0600 file and sent only as a header; it never reaches argv, stdout or an error.
 */
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { Ledger } from "../ledger/Ledger.ts";
import { type FileLock, LedgerLockTimeoutError, acquireFileLock } from "../ledger/fileLock.ts";
import { loadHerdrConnection } from "../runtime/herdr/herdrConnection.ts";
import { loadPlanCliLineage } from "../runtime/herdr/missionLineage.ts";
import { type GithubClient, createGithubClient, refConfigOf } from "./client.ts";
import { LedgerGithubStore } from "./ledgerStore.ts";
import {
  type QuorumReader,
  type RereviewRequester,
  createHerdrQuorumReader,
  createHerdrRereviewRequester,
} from "./quorum.ts";
import { loadGithubSettings } from "./settings.ts";
import { githubSync } from "./sync.ts";

export interface GithubSyncCliDeps {
  client?: GithubClient | null;
  quorum?: QuorumReader | null;
  rereview?: RereviewRequester | null;
  run?: (argv: string[]) => Promise<boolean>;
  fetch?: typeof globalThis.fetch;
  lineageDir?: string;
}

/** Longer than any sync: only a lock whose process hangs or ran on another host is reclaimed by age. */
const SYNC_LOCK_STALE_MS = 60 * 60_000;

const USAGE = "usage: pi-engineering github sync [--store <dir>] [--work <id>]\n";

export async function runGithubSyncCli(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  io: { out(text: string): void; err(text: string): void } = {
    out: (t) => void process.stdout.write(t),
    err: (t) => void process.stderr.write(t),
  },
  deps: GithubSyncCliDeps = {},
): Promise<number> {
  if (args[0] !== "sync") {
    io.err(USAGE);
    return 2;
  }
  let store: string | undefined = ".pi-eng";
  let work: string | undefined;
  for (let i = 1; i < args.length; i++) {
    if (args[i] === "--store") store = args[++i];
    else if (args[i] === "--work" || args[i] === "--mission") work = args[++i];
    else {
      io.err(USAGE);
      return 2;
    }
  }
  if (!store) {
    io.err(USAGE);
    return 2;
  }
  const agentDir = env.PI_CODING_AGENT_DIR ?? join(env.HOME ?? "~", ".pi", "agent");
  const { settings, notes } = await loadGithubSettings(agentDir);
  for (const n of notes) io.err(`${n}\n`);
  if (!settings && deps.client === undefined) {
    io.out(`${JSON.stringify({ result: "disabled" })}\n`);
    return 0;
  }
  const dir = resolve(store);
  const ledgerFile = join(dir, "ledger.jsonl");
  if (!existsSync(ledgerFile)) {
    io.err(`no ledger.jsonl in ${dir}; --store is a repository's .pi-eng directory\n`);
    return 1;
  }
  // One sync at a time: two would both run the re-review command. A lock whose process died is taken over.
  let lock: FileLock;
  try {
    lock = await acquireFileLock(join(dir, "github-sync.lock"), { waitMs: 0, staleMs: SYNC_LOCK_STALE_MS });
  } catch (error) {
    if (!(error instanceof LedgerLockTimeoutError)) throw error;
    io.out(`${JSON.stringify({ result: "busy" })}\n`);
    return 0;
  }
  let lineage: Awaited<ReturnType<typeof loadPlanCliLineage>> | undefined;
  try {
    const records = new LedgerGithubStore(await Ledger.create(ledgerFile));
    lineage = await loadPlanCliLineage(env, {
      ...(deps.lineageDir ? { lineageDir: deps.lineageDir } : {}),
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
    });
    const { connection } = await loadHerdrConnection(agentDir);
    const quorum =
      deps.quorum !== undefined
        ? deps.quorum
        : connection?.apiKey
          ? createHerdrQuorumReader(connection, deps.fetch ?? globalThis.fetch)
          : null;
    const rereview =
      deps.rereview !== undefined
        ? deps.rereview
        : connection?.apiKey
          ? createHerdrRereviewRequester(connection, deps.fetch ?? globalThis.fetch)
          : null;
    const client = deps.client !== undefined ? deps.client : createGithubClient(settings?.config);
    const report = await githubSync({
      client,
      store: records,
      cfg: refConfigOf(settings?.config),
      lineage: lineage ?? null,
      ...(work ? { missionId: work } : {}),
      ...(settings?.requiredChecks.length ? { requiredChecks: settings.requiredChecks } : {}),
      ...(settings?.rereviewCommand.length ? { rereviewCommand: settings.rereviewCommand } : {}),
      ...(settings?.rereviewEnv.length ? { rereviewEnv: settings.rereviewEnv } : {}),
      quorum,
      rereview,
      ...(deps.run ? { run: deps.run } : {}),
    });
    await records.flush();
    await lineage?.idle();
    io.out(
      `${JSON.stringify({
        result: report.status,
        corrections: report.reconcile?.corrections.length ?? 0,
        staleSignals: report.reconcile?.staleSignals.length ?? 0,
        rereviews: report.rereviews.map((r) => ({
          signalId: r.signalId,
          target: r.target,
          head: r.headSha,
          dispatch: r.dispatch,
          ...(r.ask ? { ask: r.ask.state } : {}),
        })),
        ciPrs: report.ciPrs,
        dependencyEdges: report.dependencyEdges,
        gates: report.gates,
      })}\n`,
    );
    return 0;
  } finally {
    await lineage?.idle().catch(() => undefined);
    lock.release();
  }
}
