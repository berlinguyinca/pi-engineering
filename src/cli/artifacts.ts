/**
 * CLI subcommand for artifact lock-domain repair.
 *
 * Provides the operator repair tool for artifact-lock identity fail-closed errors.
 */
import { repairLock } from "../artifacts/lockDomain.ts";

export interface ArtifactsCliOptions {
  /** The lock directory path (e.g., `<artifacts>/.artifact-locks`) */
  lockDir: string;
  /** The trusted domain token (from backup or operator input) */
  token: string;
  /** Safety interlock: must be true to proceed */
  confirm: boolean;
}

/**
 * Run the artifact repair CLI subcommand.
 *
 * @param options - CLI options including lockDir, token, and confirm flag
 * @returns Success message or throws on failure
 */
export async function runArtifactsRepair(options: ArtifactsCliOptions): Promise<string> {
  const { lockDir, token, confirm } = options;

  if (!lockDir) {
    throw new Error("--lock-dir is required");
  }

  if (!token) {
    throw new Error("--token is required");
  }

  if (!confirm) {
    throw new Error("--confirm is required to proceed with repair");
  }

  try {
    const repaired = await repairLock(lockDir, confirm, token);
    return `Lock-domain record repaired successfully.\n  Token: ${repaired.token}\n  Device: ${repaired.device}\n  Inode: ${repaired.inode}\n`;
  } catch (error) {
    throw new Error(`Repair failed: ${(error as Error).message}`);
  }
}

/**
 * Parse command-line arguments for the artifacts repair subcommand.
 *
 * @param args - Command-line arguments (e.g., process.argv.slice(2))
 * @returns Parsed options
 */
export function parseArtifactsRepairArgs(args: string[]): ArtifactsCliOptions {
  const options: ArtifactsCliOptions = {
    lockDir: "",
    token: "",
    confirm: false,
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--lock-dir" && i + 1 < args.length) {
      i += 1;
      options.lockDir = args[i] ?? "";
    } else if (arg === "--token" && i + 1 < args.length) {
      i += 1;
      options.token = args[i] ?? "";
    } else if (arg === "--confirm") {
      options.confirm = true;
    } else if (arg === "--help" || arg === "-h") {
      printArtifactsRepairHelp();
      process.exit(0);
    }
  }

  return options;
}

/**
 * Print help text for the artifacts repair subcommand.
 */
function printArtifactsRepairHelp(): void {
  console.log(`
Usage: pi artifacts repair --lock-dir <path> --token <token> --confirm

Repair an artifact lock-domain identity failure by re-attesting the domain token.

Options:
  --lock-dir <path>   The lock directory path (e.g., <artifacts>/.artifact-locks)
  --token <token>     The trusted domain token (from backup or operator input)
  --confirm           Required safety interlock; must be present to proceed
  -h, --help          Show this help message

Examples:
  pi artifacts repair --lock-dir /path/to/artifacts/.artifact-locks --token abc-123-def --confirm
`);
}
