/**
 * What "done" requires in this project: does it compile, does it have local tests?
 * Read from the files in the working directory (package.json scripts, tsconfig,
 * Cargo.toml, go.mod, pom.xml, Gradle, sbt, pytest config), never from the model.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface ProjectProfile {
  /** The project has a compile/typecheck step that must pass. */
  build: boolean;
  /** The project has local tests that must pass. */
  tests: boolean;
  /** Suggested commands, for the guidance message. */
  buildHint?: string;
  testHint?: string;
}

const NONE: ProjectProfile = { build: false, tests: false };

export function detectProject(cwd: string | undefined): ProjectProfile {
  if (!cwd) return NONE;
  const has = (f: string) => existsSync(join(cwd, f));
  const read = (f: string) => {
    try {
      return readFileSync(join(cwd, f), "utf8");
    } catch {
      return "";
    }
  };
  if (has("package.json")) {
    let scripts: Record<string, string> = {};
    try {
      scripts = (JSON.parse(read("package.json")) as { scripts?: Record<string, string> }).scripts ?? {};
    } catch {
      scripts = {};
    }
    const buildScript = ["typecheck", "build", "compile", "check"].find((k) => k in scripts);
    const tsc = has("tsconfig.json");
    const tests = "test" in scripts && !/no test specified/.test(scripts.test ?? "");
    return {
      build: Boolean(buildScript) || tsc,
      tests,
      buildHint: buildScript ? `npm run ${buildScript}` : tsc ? "npx tsc --noEmit" : undefined,
      testHint: tests ? "npm test" : undefined,
    };
  }
  if (has("Cargo.toml")) return { build: true, tests: true, buildHint: "cargo build", testHint: "cargo test" };
  if (has("go.mod")) return { build: true, tests: true, buildHint: "go build ./...", testHint: "go test ./..." };
  if (has("pom.xml")) return { build: true, tests: true, buildHint: "mvn -q compile", testHint: "mvn test" };
  if (has("build.gradle") || has("build.gradle.kts"))
    return { build: true, tests: true, buildHint: "./gradlew build -x test", testHint: "./gradlew test" };
  if (has("build.sbt")) return { build: true, tests: true, buildHint: "sbt compile", testHint: "sbt test" };
  const pyproject = read("pyproject.toml");
  if (pyproject || has("setup.py") || has("pytest.ini") || has("tests") || has("test")) {
    const tests =
      has("pytest.ini") || /\[tool\.pytest/.test(pyproject) || has("tests") || has("test") || has("conftest.py");
    return { build: false, tests, testHint: tests ? "pytest" : undefined };
  }
  return NONE;
}
