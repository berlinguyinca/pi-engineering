/**
 * Deterministic prompt classification: is this a delivery task (build/deploy an
 * application, website, API or service), and which surfaces does it touch?
 *
 * The fleet analysis behind this module (herdr-engineering verification skill set)
 * found the costliest failures in long specs pasted into plain chat: the agent never
 * entered a mission, so no acceptance gate applied. Classification is by length and
 * vocabulary only; it never asks the model.
 */

export interface DeliveryClass {
  delivery: boolean;
  web: boolean;
  deploy: boolean;
  reasons: string[];
  /** URL paths the request names (`/about`, `/compare`): the pages that must load, decided by code, not the model. */
  routes: string[];
}

const FS_ROOTS =
  /^\/(opt|usr|etc|var|tmp|private|home|Users|root|srv|bin|sbin|lib|dev|proc|mnt|Volumes|System|Library|Applications|nix|snap)(\/|$)/;
const ROUTE_RE =
  /(?:^|[\s(,;:"'`])(\/[a-z0-9][a-z0-9._~-]*(?:\/[a-z0-9._~-]+){0,2}\/?)(?=$|[\s),;:"'`?!]|\.(?:\s|$))/gim;

/** Paths in the prompt that read as site routes; filesystem paths and source files are ignored. */
export function requiredRoutes(prompt: string): string[] {
  const out = new Set<string>();
  for (const m of (prompt ?? "").matchAll(ROUTE_RE)) {
    const r = (m[1] ?? "").replace(/\/$/, "") || "/";
    if (FS_ROOTS.test(r) || /^\/(api|v\d+)(\/|$)/i.test(r)) continue; // API endpoints are verify_deploy's job
    if (/\.(py|ts|js|go|rs|md|json|ya?ml|toml|txt|sh|conf|cfg|ini|lock|png|jpe?g|svg)$/i.test(r)) continue;
    if (r.length < 2) continue;
    out.add(r);
  }
  return [...out].slice(0, 30);
}

/** Prompts this long are specifications, whatever their wording. */
export const SPEC_LENGTH = 1500;

const BUILD_RE =
  /\b(implement|build|create|develop|port|scaffold)\b[^.\n]{0,80}\b(platform|service|server|website|web ?site|web ?app|webpage|dashboard|api|mcp|frontend|ui|application|app)\b/i;
const WEB_RE =
  /\b(website|web ?site|webpage|web ?page|web ?app|frontend|front-end|dashboard|ui|look and feel|css|html|page|pages)\b/i;
const DEPLOY_RE = /\b(deploy|deployment|go live|production|prod|dns|ssl|tls|certificate|route ?53|nginx|systemd)\b/i;

export function classifyPrompt(prompt: string): DeliveryClass {
  const text = prompt ?? "";
  const reasons: string[] = [];
  const web = WEB_RE.test(text);
  const deploy = DEPLOY_RE.test(text);
  if (text.length >= SPEC_LENGTH) reasons.push(`spec-length prompt (${text.length} chars)`);
  if (BUILD_RE.test(text)) reasons.push("asks to build an application or service");
  if (/\bdeploy\b/i.test(text)) reasons.push("asks to deploy");
  return { delivery: reasons.length > 0, web, deploy, reasons, routes: web ? requiredRoutes(text) : [] };
}
