export type WorksetValidationCode =
  | "UNKNOWN_REPOSITORY"
  | "MISSING_REPOSITORY_BINDING"
  | "WRITE_DOMAIN_OUTSIDE_REPOSITORY"
  | "UNCOVERED_ACCEPTANCE"
  | "UNKNOWN_ACCEPTANCE"
  | "UNKNOWN_DEPENDENCY"
  | "DUPLICATE_TASK_ID"
  | "CYCLIC_DEPENDENCY"
  | "DECOMPOSITION_REQUIRED"
  | "TASK_BUDGET_EXCEEDED"
  | "INVALID_TASK_BUDGET"
  | "INVALID_CHECKPOINT_POLICY"
  | "INVALID_WRITE_DOMAIN"
  | "CROSS_REPOSITORY_MUTATION_UNSUPPORTED";

export class WorksetValidationError extends Error {
  readonly name = "WorksetValidationError";
  readonly code: WorksetValidationCode;
  readonly action: string;

  constructor(code: WorksetValidationCode, message: string, action: string) {
    super(`${code}: ${message}. ${action}`);
    this.code = code;
    this.action = action;
  }
}

export function canonicalizeWriteDomain(domain: string): string {
  const normalized = domain.replaceAll("\\", "/");
  if (normalized.startsWith("/") || /^[A-Za-z]:\//.test(normalized)) {
    throw new WorksetValidationError(
      "INVALID_WRITE_DOMAIN",
      `absolute write domain ${domain} is not repository-relative`,
      "Use a normalized path relative to the bound repository",
    );
  }
  const segments = normalized.replace(/\/$/, "").split("/");
  if (segments.length === 0 || segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    throw new WorksetValidationError(
      "INVALID_WRITE_DOMAIN",
      `write domain ${domain} contains empty, dot, or traversal components`,
      "Use canonical repository-relative path segments without . or ..",
    );
  }
  return segments.join("/");
}
