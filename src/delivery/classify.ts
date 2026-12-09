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
  /^\/(opt|usr|etc|var|tmp|private|home|Users|root|srv|bin|sbin|lib|dev|proc|mnt|Volumes|System|Library|Applications|nix|snap|data|workspace|scratch|mnt|media|cache|run)(\/|$)/i;
const ROUTE_TOKEN =
  /(?:^|[\s(,;:"'`])(\/[a-z0-9][a-z0-9._~-]*(?:\/[a-z0-9._~-]+){0,2}\/?)(?=$|[\s),;:"'`?!]|\.(?:\s|$))/gim;
/** A path only counts as a route when the sentence talks about pages, routes or URLs. */
const ROUTE_CONTEXT =
  /\b(page|pages|route|routes|path|paths|url|urls|served?|serving|nav|navigation|link|links|screen|screens|tab|tabs|view|views|endpoint at)\b/i;

/** Paths the request names as site routes; filesystem paths, slash commands, API paths and files are ignored. */
export function requiredRoutes(prompt: string): string[] {
  const out = new Set<string>();
  for (const sentence of (prompt ?? "").split(/(?<=[.!?\n])\s+/)) {
    if (!ROUTE_CONTEXT.test(sentence)) continue;
    for (const m of sentence.matchAll(ROUTE_TOKEN)) {
      const r = (m[1] ?? "").replace(/[.]+$/, "").replace(/\/$/, "") || "/";
      const at = m.index ?? 0;
      const lead = sentence.slice(Math.max(0, at - 12), at + 1);
      if (/\b(run|type|use|invoke|command)\s*$/i.test(lead.trimEnd()) || at === 0) continue; // slash command
      if (FS_ROOTS.test(r) || /^\/(api|v\d+)(\/|$)/i.test(r)) continue; // filesystem / API: not pages
      if (/\.(py|ts|js|go|rs|md|json|ya?ml|toml|txt|sh|conf|cfg|ini|lock|png|jpe?g|svg)$/i.test(r)) continue;
      if (r.length >= 2) out.add(r);
    }
  }
  return [...out].slice(0, 30);
}

/** Prompts this long are specifications, whatever their wording. */
export const SPEC_LENGTH = 1500;

/** An imperative build request: the verb starts a clause ("Build a ...", "please implement ..."). */
const BUILD_RE =
  /(^|[.!?;:\n]\s*|\b(please|pls|can you|could you|now|then|and|also|let's|lets)\s+)(implement|build|create|develop|scaffold|write|make)\s+(a|an|the|our|me|us|this|new|small|simple|full)?\s*([\w-]+\s+){0,4}(platform|service|website|web ?site|web ?app|webpage|web page|dashboard|frontend|front-end|application|app|server|mcp server|rest api|api service|site|portal|ui)\b(?!\s+(token|key|keys|call|calls|docs|documentation|client))/i;
const WEB_RE =
  /\b(website|web ?site|webpage|web page|web ?app|web ui|frontend|front-end|dashboard|look and feel|html|portal|site)\b/i;
const DEPLOY_RE = /\b(deploy|deployment|go live|production|dns|ssl|tls|certificate|route ?53|nginx|systemd)\b/i;
/** "deploy" as a request, not "don't deploy yet" or "why is the deploy slow". */
const DEPLOY_ASK =
  /(^|[.!?;:\n]\s*|\b(please|pls|ok|okay|now|then|and|also|can you|could you|go ahead and)\s+)(re)?deploy\b(?![^.!?\n]{0,20}\?)/i;
const NEGATED_DEPLOY = /\b(don't|do not|dont|not|never|no|without)\s+(\w+\s+){0,2}(re)?deploy/i;

export function classifyPrompt(prompt: string): DeliveryClass {
  const text = prompt ?? "";
  const reasons: string[] = [];
  const routes = requiredRoutes(text);
  const web = WEB_RE.test(text) || routes.length > 0;
  const deploy = DEPLOY_RE.test(text);
  if (text.length >= SPEC_LENGTH) reasons.push(`spec-length prompt (${text.length} chars)`);
  if (BUILD_RE.test(text)) reasons.push("asks to build an application or service");
  if (DEPLOY_ASK.test(text) && !NEGATED_DEPLOY.test(text)) reasons.push("asks to deploy");
  return { delivery: reasons.length > 0, web, deploy, reasons, routes };
}
