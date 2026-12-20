import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
export function sandboxArgs(work: string, command: string[], bridge?: string): string[] {
  const root = realpathSync(work);
  const home = realpathSync(homedir());
  if (
    root === home ||
    root === join(home, ".pi") ||
    home.startsWith(root + sep) ||
    root === "/" ||
    root !== resolve(work) ||
    !lstatSync(root).isDirectory() ||
    root.startsWith(join(home, ".pi") + sep)
  )
    throw Error("unsafe workspace");
  const deps = realpathSync(resolve(here, "../../node_modules"));
  return [
    "--die-with-parent",
    "--new-session",
    "--unshare-all",
    "--unshare-user",
    "--disable-userns",
    "--clearenv",
    // /usr can include a separate, locked /usr/local mount on Slurm workers.
    ...["/usr/bin", "/usr/lib", "/usr/lib64", "/usr/share"].flatMap((path) => ["--ro-bind", path, path]),
    "--symlink",
    "usr/lib",
    "/lib",
    "--symlink",
    "usr/lib64",
    "/lib64",
    "--symlink",
    "usr/bin",
    "/bin",
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--size",
    "134217728",
    "--tmpfs",
    "/tmp",
    "--dir",
    "/tmp/home",
    "--setenv",
    "HOME",
    "/tmp/home",
    "--setenv",
    "PATH",
    "/usr/bin:/bin",
    "--ro-bind",
    deps,
    "/opt/node_modules",
    "--ro-bind",
    root,
    "/opt/input",
    "--size",
    "134217728",
    "--tmpfs",
    "/work",
    "--chdir",
    "/work",
    ...(bridge
      ? [
          "--ro-bind",
          bridge,
          "/opt/config",
          "--ro-bind",
          join(here, "sandboxFetch.ts"),
          "/opt/sandboxFetch.ts",
          "--setenv",
          "PI_CODING_AGENT_DIR",
          "/tmp/home/.pi/agent",
          "--setenv",
          "PI_WORKER_BRIDGE",
          "1",
        ]
      : []),
    "--remount-ro",
    "/",
    "--",
    ...command,
  ];
}
const object = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
export function allowedRequest(body: unknown, model: string) {
  if (!object(body) || body.model !== model || !Array.isArray(body.messages) || body.messages.length > 256)
    throw Error();
  const messages = body.messages.map((m: unknown) => {
    if (
      !object(m) ||
      typeof m.role !== "string" ||
      !["system", "developer", "user", "assistant", "tool"].includes(m.role)
    )
      throw Error();
    const content = m.content;
    if (
      !(
        typeof content === "string" ||
        content === null ||
        (Array.isArray(content) &&
          content.every(
            (c) => object(c) && c.type === "text" && typeof c.text === "string" && Object.keys(c).length === 2,
          ))
      )
    )
      throw Error();
    if (m.tool_call_id !== undefined && typeof m.tool_call_id !== "string") throw Error();
    if (
      m.tool_calls !== undefined &&
      (!Array.isArray(m.tool_calls) ||
        !m.tool_calls.every(
          (c) =>
            object(c) &&
            typeof c.id === "string" &&
            c.type === "function" &&
            object(c.function) &&
            typeof c.function.name === "string" &&
            typeof c.function.arguments === "string",
        ))
    )
      throw Error();
    return { role: m.role, content, tool_call_id: m.tool_call_id, tool_calls: m.tool_calls };
  });
  if (
    body.tools !== undefined &&
    (!Array.isArray(body.tools) ||
      body.tools.length > 24 ||
      !body.tools.every(
        (t) =>
          object(t) &&
          t.type === "function" &&
          object(t.function) &&
          typeof t.function.name === "string" &&
          object(t.function.parameters),
      ))
  )
    throw Error();
  return {
    model,
    messages,
    tools: body.tools,
    stream: true,
    stream_options: { include_usage: true },
    max_tokens: 4096,
  };
}

// Pi can close the socket on finish_reason before the HTTP response emits finish.
export function completionTracker() {
  let partial = "";
  return (chunk: string) => {
    const lines = (partial + chunk).split("\n");
    partial = lines.pop() ?? "";
    if (partial.length > 1024 * 1024) partial = "";
    return lines.some((line) => {
      if (!line.startsWith("data:")) return false;
      try {
        const event: unknown = JSON.parse(line.slice(5));
        return (
          object(event) &&
          Array.isArray(event.choices) &&
          event.choices.some((c) => object(c) && c.finish_reason === "stop")
        );
      } catch {
        return false;
      }
    });
  };
}
