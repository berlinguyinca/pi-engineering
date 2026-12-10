/**
 * Classifiers behind the auto-trigger: does a bash command use Docker, does its
 * output show Docker is unavailable, and is a prompt about building or testing
 * with Docker. Pure; the local probe lives in guidance.ts.
 */

/** `docker`, `docker-compose` or `docker compose|buildx ...` used as a command word. */
const DOCKER_COMMAND = /(?:^|[\s;&|(`]|\$\()(?:sudo\s+)?(?:docker(?:-compose)?)(?=\s|$)/m;

export function invokesDocker(command: string): boolean {
  return DOCKER_COMMAND.test(command);
}

const UNAVAILABLE_PATTERNS: RegExp[] = [
  /docker(?:-compose)?: (?:command )?not found/i,
  /command not found: docker/i,
  /docker(?:-compose)?: no such file or directory/i,
  /cannot connect to the docker daemon/i,
  /is the docker daemon running/i,
  /error during connect/i,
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
