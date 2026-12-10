/** `pe-remote-docker` command line. */
import { parseArgs } from "node:util";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { RemoteDockerConfigError } from "./config.ts";
import { cancelCommand, logsCommand, runCommand, statusCommand } from "./run.ts";

export const USAGE = `pe-remote-docker - build and test Docker images on a Slurm cluster (never on this host)

  pe-remote-docker run [--test CMD] [--dockerfile P] [--context P] [--cpus N] [--mem M] [--time T]
                       [--cluster NAME] [--dry-run] [--detach]
  pe-remote-docker status <run-id>
  pe-remote-docker logs <run-id> [--tail N]
  pe-remote-docker cancel <run-id>

Config: <pi agent dir>/remote-docker.yaml (clusters; PE_REMOTE_DOCKER_CONFIG overrides the path),
        <repo>/.pi/remote-docker.yaml (dockerfile, context, test, cpus, mem, time, buildArgs).
Exit code of \`run\` is the remote build/test exit code.
`;

export async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === "--help" || cmd === "-h" || cmd === "help") {
    process.stdout.write(USAGE);
    return cmd ? 0 : 2;
  }
  try {
    switch (cmd) {
      case "run": {
        const { values } = parseArgs({
          args: rest,
          options: {
            test: { type: "string" },
            dockerfile: { type: "string" },
            context: { type: "string" },
            cpus: { type: "string" },
            mem: { type: "string" },
            time: { type: "string" },
            cluster: { type: "string" },
            tail: { type: "string" },
            "dry-run": { type: "boolean" },
            detach: { type: "boolean" },
          },
          allowPositionals: false,
        });
        return await runCommand({
          cwd: process.cwd(),
          agentDir: getAgentDir(),
          test: values.test,
          dockerfile: values.dockerfile,
          context: values.context,
          cpus: values.cpus,
          mem: values.mem,
          time: values.time,
          cluster: values.cluster,
          dryRun: values["dry-run"],
          detach: values.detach,
          tail: values.tail ? Number(values.tail) : undefined,
        });
      }
      case "status":
      case "cancel":
      case "logs": {
        const { values, positionals } = parseArgs({
          args: rest,
          options: { tail: { type: "string" } },
          allowPositionals: true,
        });
        const id = positionals[0];
        if (!id || positionals.length > 1) throw new RemoteDockerConfigError(`usage: pe-remote-docker ${cmd} <run-id>`);
        if (cmd === "status") return await statusCommand(id);
        if (cmd === "cancel") return await cancelCommand(id);
        return await logsCommand(id, values.tail ? Number(values.tail) : undefined);
      }
      default:
        process.stderr.write(`unknown subcommand ${JSON.stringify(cmd)}\n\n${USAGE}`);
        return 2;
    }
  } catch (err) {
    process.stderr.write(`pe-remote-docker: ${(err as Error).message}\n`);
    return err instanceof RemoteDockerConfigError ? 2 : 3;
  }
}
