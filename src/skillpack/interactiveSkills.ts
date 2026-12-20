import { statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const flag = "engineering-claude-skills";

export function claudeSkillPaths(mode: unknown, cwd: string, home: string): string[] {
  const roots = mode === "both" ? [cwd, home] : mode === "project" ? [cwd] : mode === "user" ? [home] : [];
  return roots
    .map((root) => join(root, ".claude", "skills"))
    .filter((path) => statSync(path, { throwIfNoEntry: false })?.isDirectory());
}

/** Let Pi handle parsing, duplicate names, commands and transcript expansion. */
export default function registerInteractiveSkills(pi: ExtensionAPI): void {
  if (typeof pi.registerFlag === "function" && typeof pi.on === "function") {
    pi.registerFlag(flag, {
      type: "string",
      description: "Include trusted Claude skill directories (project, user or both)",
    });
    pi.on("resources_discover", (event) => {
      const mode = pi.getFlag(flag);
      if (!mode) return;
      if (process.argv.includes("--no-skills") || process.argv.includes("-ns")) return;
      return { skillPaths: claudeSkillPaths(mode, event.cwd, homedir()) };
    });
  }
  pi.registerCommand("engineering-skills", {
    description: "List active skill commands and their source files, optionally filtered by name",
    handler: async (args, ctx) => {
      const query = args.trim().toLowerCase();
      const lines = pi
        .getCommands()
        .filter((c) => c.source === "skill" && c.name.toLowerCase().includes(query))
        .map((c) => `/${c.name}  ${c.sourceInfo.path}`)
        .sort();
      ctx.ui.notify(lines.join("\n") || "No matching skills loaded.", "info");
    },
  });
}
