/**
 * Tell the herdr terminal multiplexer which Pi Engineering build this pane runs
 * (`pane.report_metadata`, token `pi_eng_rev`), so tooling can read it back from
 * `herdr agent get <pane>`. Wire format matches herdr's own pi integration: one
 * JSON request line on the Unix socket in HERDR_SOCKET_PATH.
 *
 * Best effort and optional: without herdr (no pane id, no socket, HERDR_DISABLED=1,
 * a refusing or silent socket) it does nothing and never throws.
 */

import net from "node:net";

export const REVISION_SOURCE = "pi-engineering";
export const REVISION_TOKEN = "pi_eng_rev";
const DEFAULT_TIMEOUT_MS = 1000;

export interface ReportOptions {
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

/** Resolves true when herdr answered, false for every other outcome. Never rejects. */
export function reportBuildRevision(revision: string | null, opts: ReportOptions = {}): Promise<boolean> {
  const env = opts.env ?? process.env;
  const paneId = env.HERDR_PANE_ID?.trim();
  const socketPath = env.HERDR_SOCKET_PATH?.trim();
  if (!revision || !paneId || !socketPath || env.HERDR_DISABLED === "1") return Promise.resolve(false);
  const request = {
    id: `${REVISION_SOURCE}:rev:${Date.now()}:${Math.random().toString(36).slice(2)}`,
    method: "pane.report_metadata",
    params: { pane_id: paneId, source: REVISION_SOURCE, tokens: { [REVISION_TOKEN]: revision } },
  };
  return new Promise<boolean>((resolve) => {
    let socket: net.Socket | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      try {
        socket?.destroy();
      } catch {
        // already closed
      }
      resolve(ok);
    };
    try {
      const endpoint = process.platform === "win32" ? `\\\\.\\pipe\\${socketPath}` : socketPath;
      socket = net.createConnection(endpoint);
      socket.on("error", () => finish(false));
      socket.on("connect", () => socket?.write(`${JSON.stringify(request)}\n`));
      socket.on("data", () => finish(true));
      socket.on("end", () => finish(false));
      timer = setTimeout(() => finish(false), opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
      timer.unref?.();
    } catch {
      finish(false);
    }
  });
}

/**
 * herdr can drop a token reported in the first second or so after a pane's process appears (measured with herdr
 * 0.9.5: the pane kept its previous token), so the revision is sent at session start and again a few seconds later.
 * Re-sending the same token is idempotent. The timers are unref'd: they never keep Pi alive.
 */
export const REPORT_DELAYS_MS: readonly number[] = [0, 3000, 10000];

export function scheduleBuildRevisionReports(
  revision: string | null,
  opts: ReportOptions & { delaysMs?: readonly number[] } = {},
): void {
  if (!revision) return;
  for (const delay of opts.delaysMs ?? REPORT_DELAYS_MS) {
    if (delay <= 0) {
      void reportBuildRevision(revision, opts);
      continue;
    }
    const t = setTimeout(() => void reportBuildRevision(revision, opts), delay);
    t.unref?.();
  }
}
