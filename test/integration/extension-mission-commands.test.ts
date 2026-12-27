import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import extension, * as extensionModule from "../../extensions/index.ts";
import { EngineeringRuntime, type RuntimeMissionActivityEvent } from "../../src/runtime/EngineeringRuntime.ts";
import { writeOldMissions } from "../support/oldMissions.ts";

const execFileAsync = promisify(execFile);
type Command = { handler: (args: string, ctx: unknown) => Promise<void> | void };
type Handler = (event: unknown, ctx: unknown) => Promise<unknown> | unknown;

type Tool = {
  name: string;
  execute: (
    id: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: undefined,
    ctx: { cwd: string },
  ) => Promise<{ content: Array<{ type: string; text: string }>; details: Record<string, unknown> }>;
};

function loadHarness(): {
  commands: Map<string, Command>;
  handlers: Map<string, Handler[]>;
  tools: Map<string, Tool>;
} {
  const commands = new Map<string, Command>();
  const handlers = new Map<string, Handler[]>();
  const tools = new Map<string, Tool>();
  const pi = {
    on: (name: string, handler: Handler) => handlers.set(name, [...(handlers.get(name) ?? []), handler]),
    registerCommand: (name: string, options: Command) => commands.set(name, options),
    registerTool: (tool: Tool) => tools.set(tool.name, tool),
    registerShortcut: () => {},
    registerFlag: () => {},
    getFlag: () => undefined,
    registerMessageRenderer: () => {},
    registerMarkdownTransformer: () => {},
    registerEntryRenderer: () => {},
    setModel: async () => false,
    events: { on: () => {}, emit: () => {} },
  };
  (extension as unknown as (api: unknown) => void)(pi);
  return { commands, handlers, tools };
}

function commandContext(
  cwd: string,
  uiOverrides: Record<string, unknown> = {},
  ctxOverrides: Record<string, unknown> = {},
) {
  const notices: Array<{ text: string; level: string }> = [];
  return {
    notices,
    ctx: {
      cwd,
      mode: "tui",
      signal: undefined,
      model: undefined,
      modelRegistry: undefined,
      getContextUsage: () => undefined,
      isIdle: () => true,
      ui: {
        notify: (text: string, level: string) => notices.push({ text, level }),
        custom: () => ({ close: () => {} }),
        setFooter: () => {},
        onTerminalInput: () => () => {},
        ...uiOverrides,
      },
      ...ctxOverrides,
    },
  };
}

test("/mission-status renders acceptance-first progress and actionable stop detail", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-eng-extension-status-"));
  try {
    await writeOldMissions(root, (store, observability) => {
      const mission = store.createMission({
        title: "visible stop",
        goal: "explain stalled work",
        user_request: "explain stalled work",
        repository: root,
        base_ref: "",
        risk_profile: "medium",
        workflow_class: "engineering",
      });
      store.addAcceptanceCriterion(mission.mission_id, "first", undefined, "AC-1");
      store.addAcceptanceCriterion(mission.mission_id, "second", undefined, "AC-2");
      observability.missionCreated(mission.mission_id, mission.title);
      store.stopMission(mission.mission_id, {
        reason: "repeated recovery fingerprint exhausted",
        attemptedRecoveries: ["recovery-1", "recovery-2"],
        preservedWork: ["candidate/ref"],
        resumeCondition: "provide new material evidence",
      });
    });

    const { commands, handlers } = loadHarness();
    const command = commands.get("mission-status");
    assert.ok(command);
    const { ctx, notices } = commandContext(root);
    await command.handler("", ctx);
    const text = notices.at(-1)?.text ?? "";
    assert.match(text, /acceptance 0\/2 \(0%\)/i);
    assert.match(text, /workflow .*%/i);
    assert.match(text, /health/i);
    assert.match(text, /repo/i);
    assert.match(text, /last progress/i);
    assert.match(text, /recovery .*2/i);
    assert.match(text, /next: provide new material evidence/i);
    assert.match(text, /preserved: candidate\/ref/i);
    assert.match(text, /stop: repeated recovery fingerprint exhausted/i);
    for (const handler of handlers.get("session_shutdown") ?? []) await handler({}, ctx);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("/mission-status labels legacy acceptance unavailable and derives truthful workflow progress", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-eng-extension-legacy-status-"));
  try {
    await writeOldMissions(root, (store) => {
      const mission = store.createMission({
        title: "legacy mission",
        goal: "legacy mission",
        user_request: "legacy mission",
        repository: root,
        base_ref: "",
        risk_profile: "low",
        workflow_class: "engineering",
      });
      const done = store.createTask({
        mission_id: mission.mission_id,
        kind: "process",
        role: "planner",
        objective: "done",
      });
      store.transitionTask(done.task_id, "READY");
      store.transitionTask(done.task_id, "SUCCEEDED");
      store.createTask({
        mission_id: mission.mission_id,
        kind: "agent",
        role: "implementer",
        objective: "pending",
      });
      store.transitionMission(mission.mission_id, "CLASSIFYING");
      store.transitionMission(mission.mission_id, "CANCELED");
    });
    const { commands, handlers } = loadHarness();
    const command = commands.get("mission-status")!;
    const { ctx, notices } = commandContext(root);
    await command.handler("", ctx);
    const text = notices.at(-1)?.text ?? "";
    assert.match(text, /acceptance unavailable \(legacy\)/i);
    assert.match(text, /workflow 1\/2 \(50%\)/i);
    assert.doesNotMatch(text, /acceptance 0\/0 \(0%\)/i);
    for (const handler of handlers.get("session_shutdown") ?? []) await handler({}, ctx);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("session shutdown surfaces close failures and retains the cached runtime for retry", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-eng-extension-shutdown-retry-"));
  const originalClose = EngineeringRuntime.prototype.close;
  let failClose = true;
  try {
    EngineeringRuntime.prototype.close = async function () {
      if (failClose) {
        failClose = false;
        throw new Error("injected cached runtime close failure");
      }
      return originalClose.call(this);
    };
    const { commands, handlers } = loadHarness();
    const { ctx, notices } = commandContext(root);
    for (const handler of handlers.get("session_start") ?? []) await handler({}, ctx);

    await assert.rejects(async () => {
      for (const handler of handlers.get("session_shutdown") ?? []) await handler({}, ctx);
    }, /cached runtime close failure/i);

    await commands.get("mission-status")!.handler("", ctx);
    assert.match(notices.at(-1)?.text ?? "", /No old missions/i, "failed close must retain usable cache ownership");
    for (const handler of handlers.get("session_shutdown") ?? []) await handler({}, ctx);
  } finally {
    EngineeringRuntime.prototype.close = originalClose;
    await rm(root, { recursive: true, force: true });
  }
});

test("an open superseded by session shutdown cannot repopulate the cache and the next command reopens", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-eng-extension-shutdown-open-race-"));
  const originalOpen = EngineeringRuntime.open;
  let entered!: () => void;
  let release!: () => void;
  const openEntered = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const openGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let delayFirst = true;
  try {
    EngineeringRuntime.open = async (options) => {
      if (delayFirst) {
        delayFirst = false;
        entered();
        await openGate;
      }
      return originalOpen.call(EngineeringRuntime, options);
    };
    const { commands, handlers } = loadHarness();
    const firstContext = commandContext(root);
    const openingCommand = commands.get("mission-status")!.handler("", firstContext.ctx);
    await openEntered;
    const shutdown = (async () => {
      for (const handler of handlers.get("session_shutdown") ?? []) await handler({}, firstContext.ctx);
    })();
    release();

    await assert.rejects(Promise.resolve(openingCommand), /superseded by session shutdown/i);
    await shutdown;

    const nextContext = commandContext(root);
    await commands.get("mission-status")!.handler("", nextContext.ctx);
    assert.match(nextContext.notices.at(-1)?.text ?? "", /No old missions/i);
    for (const handler of handlers.get("session_shutdown") ?? []) await handler({}, nextContext.ctx);
  } finally {
    EngineeringRuntime.open = originalOpen;
    release();
    await rm(root, { recursive: true, force: true });
  }
});

test("concurrent first requests for one repository share a single runtime open, and shutdown closes it", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-eng-extension-single-open-"));
  const originalOpen = EngineeringRuntime.open;
  const opened: EngineeringRuntime[] = [];
  let calls = 0;
  try {
    EngineeringRuntime.open = async (options) => {
      calls++;
      const runtime = await originalOpen.call(EngineeringRuntime, options);
      opened.push(runtime);
      return runtime;
    };
    const { commands, handlers } = loadHarness();
    const first = commandContext(root);
    const second = commandContext(root);
    // Two callers race to the cold cache (at session start the panel and a session-control request do exactly this).
    await Promise.all([
      commands.get("mission-status")!.handler("", first.ctx),
      commands.get("mission-status")!.handler("", second.ctx),
    ]);
    assert.equal(calls, 1, "the second caller must join the open already in flight, not start a duplicate runtime");
    for (const handler of handlers.get("session_shutdown") ?? []) await handler({}, first.ctx);
    assert.equal(opened.length, 1);
  } finally {
    EngineeringRuntime.open = originalOpen;
    await rm(root, { recursive: true, force: true });
  }
});

test("persistent mission surfaces always pair a static percentage or zero workers with an actionable explanation", () => {
  const format = (extensionModule as Record<string, unknown>).formatMissionActivity;
  assert.equal(typeof format, "function", "the persistent panel and footer need one shared detailed formatter");
  const event = {
    missionId: "mission-1",
    title: "stalled mission",
    phase: "EXECUTING",
    state: "BLOCKED",
    health: "failed",
    approximatePercent: 0,
    acceptanceCoverage: { completed: 0, total: 14, approximatePercent: 0 },
    workflowProgress: { completed: 8, total: 10, approximatePercent: 80 },
    summary: "Agent failed",
    activeWorkers: 0,
    waitingWorkers: 0,
    failedWorkers: 1,
    lastMeaningfulProgressAt: "2026-09-27T12:00:00.000Z",
    action: "STOP",
    reason: "repeated recovery fingerprint exhausted",
    recovery: { attempt: 2, maxAttempts: 2 },
    nextAction: "provide new material evidence",
    nextActionAt: null,
    owner: null,
    repository: "repo-1",
    task: "task-4",
    preservedWork: ["candidate/ref"],
  } satisfies RuntimeMissionActivityEvent;
  const rendered = (format as (value: RuntimeMissionActivityEvent) => { phase: string; detail: string })(event);
  const visible = `${rendered.phase} ${rendered.detail}`;
  assert.match(visible, /acceptance 0\/14 \(0%\)/i);
  assert.match(visible, /workflow 8\/10 \(80%\)/i);
  assert.match(visible, /recovery 2\/2/i);
  assert.match(visible, /next provide new material evidence/i);
  assert.match(visible, /preserved candidate\/ref/i);
  assert.doesNotMatch(visible, /^Agent failed · workers 0 active$/);
});

test("/mission-status reports the execution mode decision and its reason (P6)", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-eng-extension-mode-status-"));
  try {
    await execFileAsync("git", ["init", "-q"], { cwd: root });
    await execFileAsync(
      "git",
      ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-qm", "init"],
      { cwd: root },
    );
    await writeOldMissions(root, (store, observability) => {
      const mission = store.createMission({
        title: "mode decision",
        goal: "mode decision",
        user_request: "mode decision",
        repository: root,
        base_ref: "",
        risk_profile: "low",
        workflow_class: "engineering",
      });
      store.updateMission(mission.mission_id, {
        execution_mode: { mode: "single", reason: "auto: the gateway does not advertise role capabilities" },
      });
    });
    const { commands, handlers } = loadHarness();
    const { ctx, notices } = commandContext(root);
    await commands.get("mission-status")!.handler("", ctx);
    const text = notices.at(-1)?.text ?? "";
    assert.match(text, /execution mode: single — auto: the gateway does not advertise role capabilities/i);
    assert.ok(
      notices.every((notice) => !notice.text.startsWith("working: output")),
      "live timer updates belong in persistent surfaces, not notifications",
    );
    for (const handler of handlers.get("session_shutdown") ?? []) await handler({}, ctx);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("/mission-status shows per-task routing provenance (P4)", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-eng-extension-model-status-"));
  try {
    await execFileAsync("git", ["init", "-q"], { cwd: root });
    await execFileAsync(
      "git",
      ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-qm", "init"],
      { cwd: root },
    );
    await writeOldMissions(root, (store, observability) => {
      const mission = store.createMission({
        title: "model provenance",
        goal: "model provenance",
        user_request: "model provenance",
        repository: root,
        base_ref: "",
        risk_profile: "low",
        workflow_class: "engineering",
      });
      observability.workerStarted(mission.mission_id, "wk-model", {
        taskId: "TSK-abc123",
        model: "gw/special-model",
      });
    });
    const { commands, handlers } = loadHarness();
    const { ctx, notices } = commandContext(root);
    await commands.get("mission-status")!.handler("", ctx);
    const text = notices.at(-1)?.text ?? "";
    assert.match(text, /models:.*gw\/special-model/i, `the operator must see the task model; got: ${text}`);
    for (const handler of handlers.get("session_shutdown") ?? []) await handler({}, ctx);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("mission activity foregrounds live ages and the serving model before truncated metadata", () => {
  const event = {
    missionId: "MSN-live",
    title: "live",
    phase: "EXECUTING",
    state: "EXECUTING",
    health: "waiting",
    approximatePercent: 0,
    acceptanceCoverage: { completed: 0, total: 1, approximatePercent: 0 },
    workflowProgress: { completed: 0, total: 1, approximatePercent: 0 },
    summary: "waiting for model",
    activeWorkers: 1,
    waitingWorkers: 0,
    failedWorkers: 0,
    lastMeaningfulProgressAt: "2026-10-20T12:00:00Z",
    lastHeartbeatAt: "2026-10-20T12:00:18Z",
    lastOutputAt: "2026-10-20T12:00:15Z",
    observedAt: "2026-10-20T12:00:20Z",
    waitingReason: "model_request",
    waitingSince: "2026-10-20T12:00:00Z",
    workersDetail: [
      {
        workerId: "w1",
        taskId: "t1",
        model: "metabolomics/flash-next",
        lastOutputAt: "2026-10-20T12:00:15Z",
        lastHeartbeatAt: "2026-10-20T12:00:18Z",
        lastMeaningfulProgressAt: "2026-10-20T12:00:00Z",
        route: "fast",
        status: "running",
        currentActivity: "waiting for model",
      },
    ],
    action: "CONTINUE",
    reason: "active",
    recovery: { attempt: 0, maxAttempts: 3 },
    nextAction: "monitor",
    nextActionAt: null,
    owner: "owner".repeat(100),
    repository: "repo".repeat(100),
    task: "t1",
    preservedWork: [],
  } satisfies RuntimeMissionActivityEvent;
  const rendered = extensionModule.formatMissionActivity(event);
  assert.match(rendered.detail.slice(0, 640), /Now: waiting for model/);
  assert.match(rendered.detail.slice(0, 640), /output 5s ago/);
  assert.match(rendered.detail.slice(0, 640), /heartbeat 2s ago/);
  assert.match(rendered.detail.slice(0, 640), /progress 20s ago/);
  assert.match(rendered.detail.slice(0, 640), /fast → metabolomics\/flash-next/);
  assert.match(rendered.missionStatus.live ?? "", /WAITING/);

  const mixed: RuntimeMissionActivityEvent = {
    ...event,
    health: "stalled",
    lastMeaningfulProgressAt: "2026-10-20T12:00:19Z",
    lastHeartbeatAt: "2026-10-20T12:00:19Z",
    lastOutputAt: "2026-10-20T12:00:19Z",
    workersDetail: [
      { ...event.workersDetail[0], workerId: "busy", currentActivity: "writing tests", health: "active" },
      {
        ...event.workersDetail[0],
        workerId: "stuck",
        currentActivity: "running stuck tests",
        health: "stalled",
        lastHeartbeatAt: "2026-10-20T12:00:00Z",
        lastOutputAt: "2026-10-20T12:00:01Z",
        lastMeaningfulProgressAt: "2026-10-20T12:00:02Z",
      },
    ],
  };
  const stuck = extensionModule.formatMissionActivity(mixed);
  assert.match(stuck.detail, /Now: running stuck tests/);
  assert.match(stuck.detail, /output 19s ago/);
  assert.match(stuck.detail, /heartbeat 20s ago/);
  assert.match(stuck.detail, /progress 18s ago/);
  assert.doesNotMatch(stuck.detail, /heartbeat 1s ago|progress 1s ago/);

  const recovered = extensionModule.formatMissionActivity({
    ...event,
    health: "active",
    workersDetail: [
      {
        ...event.workersDetail[0],
        workerId: "previous-attempt",
        status: "failed",
        health: "failed",
        currentActivity: "old failed attempt",
        model: "old/model",
      },
      {
        ...event.workersDetail[0],
        workerId: "retry",
        status: "running",
        health: "active",
        currentActivity: "verifying successful retry",
        model: "new/model",
        lastOutputAt: "2026-10-20T12:00:19Z",
      },
    ],
  });
  assert.match(recovered.detail, /Now: verifying successful retry/);
  assert.match(recovered.detail, /new\/model/);
  assert.match(recovered.detail, /output 1s ago/);
  assert.doesNotMatch(recovered.detail, /old failed attempt|old\/model/);
});
