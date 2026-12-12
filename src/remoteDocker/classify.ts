/**
 * Classifiers behind the auto-trigger: does a bash command use Docker, does its
 * output show Docker is unavailable, and is a prompt about building or testing
 * with Docker. Pure; the local probe lives in guidance.ts.
 */

/** Split a shell line into simple-command segments at `; & | ( ) newline` outside quotes. */
function commandSegments(command: string): string[] {
  const segments: string[] = [];
  let cur = "";
  let quote: string | undefined;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i] as string;
    if (quote) {
      cur += ch;
      if (ch === quote) quote = undefined;
      else if (ch === "\\" && quote === '"') cur += command[++i] ?? "";
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
    } else if (ch === "\\") {
      cur += ch + (command[++i] ?? "");
    } else if (";&|()`\n".includes(ch)) {
      segments.push(cur);
      cur = "";
    } else cur += ch;
  }
  segments.push(cur);
  return segments;
}

const WRAPPERS = new Set(["sudo", "env", "time", "command", "exec", "nohup", "nice"]);

/**
 * True when some simple command in the line runs the LOCAL docker client: `docker`, `docker-compose`
 * (optionally behind sudo/env/time and VAR=x prefixes) as the command word. `ssh host docker ...`, quoted text
 * and look-alikes (`pe-remote-docker`, `npm run docker-build`) do not count.
 */
export function invokesDocker(command: string): boolean {
  for (const seg of commandSegments(command)) {
    const words = seg.trim().split(/\s+/);
    let i = 0;
    while (
      i < words.length &&
      (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i] as string) || WRAPPERS.has(words[i] as string))
    )
      i++;
    if (/^(?:docker|docker-compose)$/.test(words[i] ?? "")) return true;
  }
  return false;
}

const UNAVAILABLE_PATTERNS: RegExp[] = [
  /docker(?:-compose)?: (?:command )?not found/i,
  /command not found: docker/i,
  /docker(?:-compose)?: no such file or directory/i,
  /cannot connect to the docker daemon/i,
  /is the docker daemon running/i,
  /failed to connect to the docker api/i,
  /colima (?:is )?not running/i,
  /docker\.sock.{0,80}(?:no such file|connection refused|permission denied)/i,
  /(?:no such file|connection refused).{0,80}docker\.sock/i,
  /docker daemon is not running/i,
  /unable to get image.{0,200}(?:cannot connect|docker daemon)/i,
  /could not find (?:the )?docker (?:daemon|socket)/i,
];

export function dockerUnavailableInOutput(output: string): boolean {
  return UNAVAILABLE_PATTERNS.some((re) => re.test(output));
}

const DOCKER_TERM = /\b(docker|dockerfile|docker[- ]compose|buildx|container images?|containers?)\b/i;
const ACTION_TERM = /\b(build|builds|building|test|tests|testing|run|running|compose|verify|image|images|smoke|ci)\b/i;

export function isDockerBuildPrompt(prompt: string): boolean {
  return DOCKER_TERM.test(prompt) && ACTION_TERM.test(prompt);
}

export const REMOTE_DOCKER_TOOL_GUIDANCE =
  "[pi-engineering] Local Docker is unavailable on this host and must not be started here. Run the Docker build/test on the Slurm cluster instead: `pe-remote-docker run --test '<test command>'` (builds the Dockerfile from HEAD plus uncommitted changes and prints compact JSON; see the pe-remote-docker skill, `pe-remote-docker --help`). This is guidance only; your command was not changed.";

export const REMOTE_DOCKER_PROMPT_GUIDANCE =
  "[pi-engineering] This request involves building or testing Docker images or containers, and local Docker is not available on this host (never start Docker or Colima here). Use `pe-remote-docker run --test '<test command>'` to build and test on the Slurm cluster; load the pe-remote-docker skill for the commands, the `.pi/remote-docker.yaml` repo config and how to read the result.";
