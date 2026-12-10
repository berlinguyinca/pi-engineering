import { randomUUID } from "node:crypto";
import { type ToolDefinition, defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { ArtifactStore } from "../artifacts/ArtifactStore.ts";
import type { ContextBroker } from "../context/ContextBroker.ts";
import { type Actor, type Evidence, type LedgerEntity, isMachineEvidence } from "../core/types.ts";
import type { Ledger } from "../ledger/Ledger.ts";
import { countClaims, countGuardMessage, countsAreBacked, metricsFromOutput } from "../ledger/claimDiscipline.ts";
import type { Orchestrator } from "../orchestration/orchestrator.ts";

/** Shared services bound to the current repository's runtime. */
export interface CoreServices {
  ledger: Ledger;
  artifacts: ArtifactStore;
  broker: ContextBroker | null;
  currentWorkItemId: () => string | null;
  actor: () => Actor;
  /** Optional orchestrator for automatic intent-driven missions (spec 06). */
  orchestrator?: Orchestrator | null;
  /** Resolve the current repo base ref. */
  baseRef?: () => Promise<string> | string;
  /** Authorized repository selected for this tool execution. */
  repoId?: string;
  repositoryRoot?: string;
}

/** Resolve a machine reference rather than trusting an agent-supplied prefix. */
export async function hasRecordedEvidence(
  ref: string | undefined,
  services: Pick<CoreServices, "ledger" | "artifacts">,
): Promise<boolean> {
  if (!ref || !isMachineEvidence(ref)) return false;
  if (ref.startsWith("artifact://")) {
    try {
      // Metadata discovery is deliberately cheap and does not authenticate
      // content. A bounded page validates the full digest on first access and
      // reuses it only while the pinned file's identity remains unchanged.
      return (
        services.artifacts.getByUri(ref) !== undefined &&
        (await services.artifacts.readSliceByUri(ref, 0, 1)) !== undefined
      );
    } catch {
      return false;
    }
  }
  const id = ref.startsWith("test-run://") ? ref.slice("test-run://".length) : ref;
  const evidence = services.ledger.getEvidence(id);
  return evidence !== undefined && evidence.trust !== "unverified";
}

/** How much stored output the count guard reads from each end of an artifact. */
const COUNT_GUARD_HEAD_CHARS = 8_000;
const COUNT_GUARD_TAIL_CHARS = 24_000;

/**
 * The largest captured output `ledger_evidence` stores. A command that printed
 * megabytes is not evidence of anything extra; the tail of a stack trace is what
 * a reader needs, and an unbounded string in the ledger is a memory hazard.
 */
const MAX_EVIDENCE_OUTPUT_CHARS = 200_000;

/** Evidence type labels are free-form but canonical: `repro`, `verify.unit`, `probe.api`. */
const EVIDENCE_KIND_RE = /^[a-z][a-z0-9._-]{1,40}$/;

/** The trust of the evidence entity behind a reference; an artifact:// URI carries no trust of its own. */
function evidenceTrust(ref: string | undefined, services: Pick<CoreServices, "ledger">): Evidence["trust"] | null {
  if (!ref || ref.startsWith("artifact://")) return null;
  const id = ref.startsWith("test-run://") ? ref.slice("test-run://".length) : ref;
  return services.ledger.getEvidence(id)?.trust ?? null;
}

/**
 * The stored output behind an evidence reference: both ends, because a test
 * runner prints its plan at the start (`1..12`) and its summary at the end
 * (`# tests 12`), and a count may be reported at either.
 */
async function evidenceOutputText(
  ref: string,
  services: Pick<CoreServices, "ledger" | "artifacts">,
): Promise<{ evidence: Evidence | null; text: string | null }> {
  const readWindow = async (uri: string): Promise<string | null> => {
    try {
      const meta = services.artifacts.getByUri(uri);
      const size = meta?.size ?? 0;
      if (!meta || size <= COUNT_GUARD_HEAD_CHARS + COUNT_GUARD_TAIL_CHARS) {
        const whole = await services.artifacts.readSliceByUri(uri, 0, Math.max(size, COUNT_GUARD_TAIL_CHARS));
        return whole?.content ?? null;
      }
      const [head, tail] = await Promise.all([
        services.artifacts.readSliceByUri(uri, 0, COUNT_GUARD_HEAD_CHARS),
        services.artifacts.readSliceByUri(uri, size - COUNT_GUARD_TAIL_CHARS, COUNT_GUARD_TAIL_CHARS),
      ]);
      return [head?.content, tail?.content].filter((part): part is string => typeof part === "string").join("\n…\n");
    } catch {
      return null;
    }
  };
  if (ref.startsWith("artifact://")) return { evidence: null, text: await readWindow(ref) };
  const id = ref.startsWith("test-run://") ? ref.slice("test-run://".length) : ref;
  const evidence = services.ledger.getEvidence(id) ?? null;
  if (!evidence) return { evidence: null, text: null };
  const windows = await Promise.all((evidence.artifacts ?? []).slice(0, 2).map((uri) => readWindow(uri)));
  const text = windows.filter((w): w is string => typeof w === "string").join("\n");
  return { evidence, text: text.length > 0 ? text : null };
}

/**
 * The semantic tools the runtime exposes to both the interactive session and
 * fresh-context workers (spec §10.3, §8.3 role tool schemas). They return compact
 * summaries and artifact references rather than bulk content.
 *
 * `resolve(cwd)` returns the services for a working directory, so the same tool
 * definitions work in the interactive session (resolved by the current cwd) and
 * in worker sessions (bound to the runtime's fixed services).
 */
/** What a tool reports when its runtime service is unavailable for the cwd, with the reason when known. */
export function notInitializedText(subject: string, reason: string | null | undefined): string {
  if (!reason) return `${subject} not initialized for this directory.`;
  return `${subject} not initialized for this directory: ${reason}`;
}

export function buildCoreTools(
  resolve: (cwd: string, missionId?: string) => CoreServices | null | Promise<CoreServices | null>,
  options: {
    /** Why services are unavailable for a cwd (the real open failure), surfaced in tool results. */
    unavailableReason?: (cwd: string) => string | null | undefined;
  } = {},
): ToolDefinition[] {
  const servicesFor = (cwd: string, missionId?: string): Promise<CoreServices | null> =>
    Promise.resolve(resolve(cwd, missionId));
  const notInitialized = (subject: string, cwd: string): string =>
    notInitializedText(subject, options.unavailableReason?.(cwd));
  const ledgerRead = defineTool({
    name: "ledger_read",
    label: "Ledger Read",
    description: "List Engineering Ledger entities as compact summaries.",
    parameters: Type.Object({
      kind: Type.Optional(
        Type.String({ description: "fact|hypothesis|finding|decision|requirement|invariant|candidate|evidence" }),
      ),
      work_item_id: Type.Optional(Type.String()),
      limit: Type.Optional(Type.Number()),
    }),
    async execute(_id, params, _sig, _onUpdate, ctx) {
      const services = await servicesFor(ctx.cwd);
      if (!services)
        return {
          content: [{ type: "text", text: notInitialized("Engineering runtime", ctx.cwd) }],
          details: {},
        };
      const wi = (params.work_item_id as string | undefined) ?? services.currentWorkItemId();
      let entities = services.ledger.listEntities(undefined, wi ?? undefined);
      if (params.kind) {
        const k = String(params.kind);
        if (k === "candidate" || k === "evidence") {
          const rows =
            k === "candidate"
              ? services.ledger.listCandidates(wi ?? undefined).map((c) => ({
                  id: c.id,
                  work_item_id: c.work_item_id,
                  status: c.status,
                  branch: c.branch,
                  base_commit: c.base_commit,
                  evidence_ids: c.evidence_ids,
                  rejection_reason: c.rejection_reason,
                }))
              : // listEvidence filters by candidate id only; when scoped to a work
                // item, resolve that item's candidate ids first so evidence rows
                // are actually scoped to the work item (not the whole store).
                (() => {
                  const candIds = wi ? new Set(services.ledger.listCandidates(wi).map((c) => c.id)) : null;
                  return services.ledger
                    .listEvidence()
                    .filter((e) => !candIds || (e.candidate_id != null && candIds.has(e.candidate_id)))
                    .map((e) => ({
                      id: e.id,
                      type: e.type,
                      status: e.status,
                      trust: e.trust,
                      exit_code: e.exit_code,
                      summary: e.summary,
                      artifacts: e.artifacts,
                    }));
                })();
          return {
            content: [{ type: "text", text: JSON.stringify(rows.slice(0, params.limit ?? 20), null, 2) }],
            details: { rows },
          };
        }
        entities = entities.filter((e) => e.kind === k);
      }
      const rows = entities.slice(-(params.limit ?? 20)).map((e) => ({
        id: e.id,
        kind: e.kind,
        status: e.status,
        claim: e.claim.slice(0, 200),
        evidence: e.evidence,
        confidence: e.confidence,
        severity: e.severity,
        candidate_id: e.candidate_id,
      }));
      return { content: [{ type: "text", text: JSON.stringify(rows, null, 2) }], details: { rows } };
    },
  });

  const ledgerClaim = defineTool({
    name: "ledger_claim",
    label: "Ledger Claim",
    // Rationale (kept out of the per-request declaration): hypotheses stay open even with
    // evidence; a heartbeat proves liveness, not progress; a cited reference does not establish
    // a causal explanation. Those rules are enforced or stated in the result text, not here.
    description:
      "Record a fact, hypothesis, finding or decision in the Engineering Ledger, once per claim. Cite `evidence` (an EVID- id from ledger_evidence, or an artifact:// URI) for observations; omit it for unverified claims. A claim stating a count (tests, files, lines, commits) is refused unless the cited output contains that number.",
    parameters: Type.Object({
      kind: Type.Unsafe<"fact" | "hypothesis" | "finding" | "decision">({
        type: "string",
        enum: ["fact", "hypothesis", "finding", "decision"],
      }),
      claim: Type.String(),
      evidence: Type.Optional(Type.String({ description: "EVID- id or artifact:// URI" })),
      severity: Type.Optional(Type.String({ description: "findings: info|low|medium|high|critical" })),
    }),
    async execute(_id, params, _sig, _onUpdate, ctx) {
      const services = await servicesFor(ctx.cwd);
      if (!services)
        return {
          content: [{ type: "text", text: notInitialized("Engineering runtime", ctx.cwd) }],
          details: {},
        };
      const ref = params.evidence ? String(params.evidence) : undefined;
      // Prefixes classify references; they cannot authenticate evidence (INV-006).
      const machine = await hasRecordedEvidence(ref, services);
      // A count is the easiest claim to invent, so it never enters on a bare
      // assertion: the number must appear in the machine output cited (issue #507).
      const counts = countClaims(String(params.claim));
      if (counts.length > 0) {
        const backed = ref && machine ? await evidenceOutputText(ref, services) : { evidence: null, text: null };
        const { ok, unbacked } = countsAreBacked(counts, backed.evidence, backed.text);
        if (!ok) {
          return {
            content: [{ type: "text", text: countGuardMessage(unbacked, ref) }],
            details: { refused: "count_without_metric_evidence", unbacked },
          };
        }
      }
      const claimText = String(params.claim);
      const evidenceRefs = machine ? [String(params.evidence)] : [];
      const status = params.kind === "finding" || params.kind === "hypothesis" ? "open" : machine ? "verified" : "open";
      // The same claim, kind and evidence already recorded is not recorded twice. The model
      // that re-submits one is told it is stored, with its id, so it moves on instead of looping.
      // Only while the earlier entity still has the status a fresh claim would get: once it was
      // resolved, rejected or otherwise moved on, a recurrence is a new claim and must re-enter
      // the ledger (e.g. a fixed finding that regressed must show up as open again).
      const workItem = services.currentWorkItemId();
      const existing = services.ledger
        .listEntities(params.kind as LedgerEntity["kind"], workItem ?? undefined)
        .find(
          (e) =>
            e.claim === claimText && e.status === status && (e.evidence ?? []).join("\n") === evidenceRefs.join("\n"),
        );
      if (existing) {
        return {
          content: [
            {
              type: "text",
              text: `Already recorded as ${existing.id} (${existing.kind}, status ${existing.status}). Nothing more to do for this claim; do not call ledger_claim with it again.${
                ref && !machine ? " The evidence reference you cited did not resolve to recorded evidence." : ""
              }`,
            },
          ],
          details: {
            id: existing.id,
            kind: existing.kind,
            status: existing.status,
            duplicate: true,
            evidenceResolved: machine,
          },
        };
      }
      const entity = await services.ledger.recordEntity(
        params.kind as "fact" | "hypothesis" | "finding" | "decision",
        claimText,
        status as never,
        services.actor(),
        workItem,
        { evidence: evidenceRefs, severity: params.severity as never },
      );
      // Saying *how* the evidence is backed is part of the answer: an `observed`
      // record is output a caller supplied, which is inspectable but is not the
      // runtime having run the command itself.
      const trust = evidenceTrust(ref, services);
      const evidenceNote = machine
        ? `Evidence reference resolved${trust === "observed" ? " (trust observed: caller-supplied output; the runtime did not run the command)" : ""}; it does not by itself establish a cause.`
        : "No evidence cited, so it is stored as an unverified claim.";
      return {
        content: [
          {
            type: "text",
            text: `Recorded ${entity.kind} ${entity.id} (status ${entity.status}). Done; do not call ledger_claim again for this claim. ${evidenceNote}`,
          },
        ],
        details: {
          id: entity.id,
          kind: entity.kind,
          status: entity.status,
          evidenceResolved: machine,
          backedBy: trust,
        },
      };
    },
  });

  const ledgerEvidence = defineTool({
    name: "ledger_evidence",
    label: "Ledger Evidence",
    // Rationale: there is deliberately no parameter for a count, status or trust level, because a
    // number the caller asserts is not a measurement. Status derives from the exit code, metrics
    // are parsed from the stored output, and trust is always `observed` (the runtime did not run
    // the command; a reviewer can re-run it).
    description:
      "Store the verbatim output of a command you ran as ledger evidence. Returns an EVID- id to cite in ledger_claim. Status comes from exit_code; counts are parsed from the output.",
    parameters: Type.Object({
      command: Type.String({ description: "Exact command line" }),
      output: Type.String({ description: "Captured stdout+stderr, verbatim" }),
      exit_code: Type.Integer({ minimum: -1 }),
      kind: Type.Optional(Type.String({ description: "repro (default) | verify.unit | probe.api ..." })),
      entity: Type.Optional(Type.String({ description: "Entity id to attach to (FND-..., FACT-...)" })),
      candidate: Type.Optional(Type.String({ description: "Candidate id (CND-...)" })),
    }),
    async execute(_id, params, _sig, _onUpdate, ctx) {
      const services = await servicesFor(ctx.cwd);
      if (!services)
        return {
          content: [{ type: "text", text: notInitialized("Engineering runtime", ctx.cwd) }],
          details: {},
        };
      const refuse = (text: string, refused: string) => ({
        content: [{ type: "text" as const, text }],
        details: { refused },
        isError: true as const,
      });
      const command = String(params.command ?? "").trim();
      if (!command)
        return refuse("Refused: no command. Evidence without provenance is an anonymous blob.", "no_command");
      const exitCode = Number(params.exit_code);
      if (!Number.isInteger(exitCode))
        return refuse(
          "Refused: exit_code must be an integer — status is derived from it, never asserted.",
          "bad_exit_code",
        );
      const kind = params.kind ? String(params.kind) : "repro";
      if (!EVIDENCE_KIND_RE.test(kind))
        return refuse(`Refused: kind "${kind}" must match ${EVIDENCE_KIND_RE.source}.`, "bad_kind");
      const captured = typeof params.output === "string" ? params.output : "";
      if (captured.trim().length === 0)
        return refuse(
          "Refused: empty output. Record what the command printed, not a summary of it — a paraphrase is the claim this tool exists to support.",
          "empty_output",
        );
      const truncated = captured.length > MAX_EVIDENCE_OUTPUT_CHARS;
      const content = truncated
        ? `${captured.slice(0, MAX_EVIDENCE_OUTPUT_CHARS)}\n… [ledger_evidence truncated the capture at ${MAX_EVIDENCE_OUTPUT_CHARS} characters]\n`
        : captured;
      // The metrics are read out of the stored text here, so the number a later
      // count guard looks for is the number this artifact actually contains.
      const { metrics, ambiguous } = metricsFromOutput(content);
      const artifact = await services.artifacts.put(
        "evidence",
        `evidence-${randomUUID()}`,
        content,
        `exit ${exitCode}: ${content.slice(0, 500)}`,
      );
      const recorded = await services.ledger.recordEvidence(
        params.candidate ? String(params.candidate) : null,
        kind,
        command.split(/\s+/)[0]!,
        command,
        exitCode,
        exitCode === 0 ? "passed" : "failed",
        {
          exitCode,
          outputChars: content.length,
          ...(truncated ? { truncated: true } : {}),
          ...metrics,
          ...(ambiguous.length > 0 ? { ambiguousMetrics: ambiguous } : {}),
        },
        [artifact.uri],
        // The runtime did not run this command. Nothing in the parameters can
        // raise that: `deterministic` and `authoritative` belong to verification
        // the runtime performed itself (src/verify/Verifier.ts).
        "observed",
        services.currentWorkItemId(),
        services.actor(),
      );
      let attached = false;
      if (params.entity) {
        const updated = await services.ledger.attachEvidence(
          String(params.entity),
          recorded.id,
          services.currentWorkItemId(),
          services.actor(),
        );
        attached = updated !== null;
      }
      const stated = Object.entries(metrics)
        .map(([noun, value]) => `${noun}=${value}`)
        .join(", ");
      return {
        content: [
          {
            type: "text",
            text: `Recorded ${recorded.id} (type ${kind}, trust observed, status ${recorded.status}, exit ${exitCode}) at ${artifact.uri}. ${
              stated
                ? `Metrics read from the output: ${stated}${ambiguous.length ? ` (ambiguous: ${ambiguous.join(", ")})` : ""}. `
                : "No counts appear in the output. "
            }${
              params.entity
                ? attached
                  ? `Attached to ${String(params.entity)}. `
                  : `Nothing attached: entity ${String(params.entity)} does not exist, though the evidence record stands. `
                : ""
            }Cite it in ledger_claim as evidence: "${recorded.id}". Attested output — re-run the command to prove it.`,
          },
        ],
        details: {
          id: recorded.id,
          uri: artifact.uri,
          kind,
          trust: recorded.trust,
          status: recorded.status,
          exitCode,
          metrics,
          ...(ambiguous.length > 0 ? { ambiguousMetrics: ambiguous } : {}),
          truncated,
          attached,
        },
      };
    },
  });

  const artifactRead = defineTool({
    name: "artifact_read",
    label: "Artifact Read",
    description: "Read a stored artifact:// URI in bounded slices; page with offset.",
    parameters: Type.Object({
      uri: Type.String(),
      offset: Type.Optional(Type.Number({ description: "Character offset" })),
      max_chars: Type.Optional(Type.Number()),
    }),
    async execute(_id, params, _sig, _onUpdate, ctx) {
      const services = await servicesFor(ctx.cwd);
      if (!services)
        return {
          content: [{ type: "text", text: notInitialized("Engineering runtime", ctx.cwd) }],
          details: {},
        };
      const meta = services.artifacts.getByUri(String(params.uri));
      if (!meta)
        return { content: [{ type: "text", text: "Artifact not found." }], details: { found: false }, isError: true };
      const offset = params.offset ? Math.max(0, Number(params.offset)) : 0;
      const cap = params.max_chars ? Math.max(1, Number(params.max_chars)) : 12000;
      let read;
      try {
        read = await services.artifacts.readSliceByUri(String(params.uri), offset, cap);
      } catch (error) {
        return {
          content: [{ type: "text", text: `Artifact integrity failure: ${String(error)}` }],
          details: { found: false },
          isError: true,
        };
      }
      // A missing content file must surface as an error, not a silent empty
      // result (a reviewer would otherwise judge an empty diff and could
      // report no findings, enabling silent promotion).
      if (read == null) {
        return {
          content: [{ type: "text", text: "Artifact metadata exists but its content file is missing." }],
          details: { found: false },
          isError: true,
        };
      }
      const slice = read.content;
      const more = offset + cap < meta.size;
      const out = more
        ? `${slice}\n… [truncated; call artifact_read with offset=${read.nextOffset} to continue]`
        : slice;
      return {
        content: [{ type: "text", text: out }],
        details: { uri: meta.uri, size: meta.size, summary: meta.summary, offset, more },
      };
    },
  });

  const repoSearch = defineTool({
    name: "repo_search",
    label: "Repo Search",
    description: "Search the repository for symbols or text.",
    parameters: Type.Object({
      query: Type.String(),
      limit: Type.Optional(Type.Number()),
    }),
    async execute(_id, params, _sig, _onUpdate, ctx) {
      const services = await servicesFor(ctx.cwd);
      if (!services)
        return {
          content: [{ type: "text", text: notInitialized("Engineering runtime", ctx.cwd) }],
          details: {},
        };
      if (!services.broker) return { content: [{ type: "text", text: "Not a git repository." }], details: {} };
      const hits = await services.broker.search(String(params.query), params.limit ?? 40);
      const text = hits.length ? hits.map((h) => `${h.path}:${h.line} — ${h.text}`).join("\n") : "No matches.";
      return {
        content: [{ type: "text", text }],
        details: { hits: hits.length, ...(services.repoId ? { repoId: services.repoId } : {}) },
      };
    },
  });

  const symbol = defineTool({
    name: "symbol",
    label: "Symbol",
    description: "Read a slice of a repository file.",
    parameters: Type.Object({
      path: Type.String({ description: "Relative to repo root" }),
      offset: Type.Optional(Type.Number({ description: "Start line, 0-based" })),
      limit: Type.Optional(Type.Number({ description: "Line count" })),
    }),
    async execute(_id, params, _sig, _onUpdate, ctx) {
      const services = await servicesFor(ctx.cwd);
      if (!services)
        return {
          content: [{ type: "text", text: notInitialized("Engineering runtime", ctx.cwd) }],
          details: {},
        };
      if (!services.broker) return { content: [{ type: "text", text: "Not a git repository." }], details: {} };
      const text = await services.broker.readSlice(String(params.path), params.offset ?? 0, params.limit ?? 120);
      if (text === null)
        return { content: [{ type: "text", text: "File not found." }], details: { found: false }, isError: true };
      return { content: [{ type: "text", text }], details: { path: params.path } };
    },
  });

  const testsFor = defineTool({
    name: "tests_for",
    label: "Tests For",
    description: "Find test files relevant to the given symbols.",
    parameters: Type.Object({
      symbols: Type.Array(Type.String()),
      limit: Type.Optional(Type.Number()),
    }),
    async execute(_id, params, _sig, _onUpdate, ctx) {
      const services = await servicesFor(ctx.cwd);
      if (!services)
        return {
          content: [{ type: "text", text: notInitialized("Engineering runtime", ctx.cwd) }],
          details: {},
        };
      if (!services.broker) return { content: [{ type: "text", text: "Not a git repository." }], details: {} };
      const tests = await services.broker.testsFor(params.symbols as string[], params.limit ?? 20);
      return {
        content: [{ type: "text", text: tests.length ? tests.join("\n") : "No relevant tests found." }],
        details: { tests },
      };
    },
  });

  return [ledgerRead, ledgerClaim, artifactRead, repoSearch, symbol, testsFor, ledgerEvidence];
}
