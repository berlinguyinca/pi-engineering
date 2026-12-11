/**
 * Wires history trimming into pi's `context` event.
 *
 * pi passes the handler a deep copy of the conversation (system messages excluded) and
 * sends whatever it returns; the session file is never touched. Returning `undefined`
 * leaves the request exactly as pi built it, including any mid-conversation system messages
 * and therefore its cached prefix. Returning a changed list makes pi replay the current
 * prompt and tool declarations as ONE leading system message ahead of the returned
 * messages (runner.js `restoreSystemMessages`), so once trimming starts the system head is
 * the replayed one. That head is a pure function of the system messages, so it is
 * byte-stable from request to request; the switch happens once, at the first boundary step,
 * where the prefix changes anyway.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { trimHistory } from "./historyTrim.ts";
import { type HistoryTrimConfig, resolveHistoryTrimConfig } from "./historyTrimConfig.ts";

export function registerHistoryTrim(pi: ExtensionAPI, config: HistoryTrimConfig = resolveHistoryTrimConfig()): void {
  if (!config.enabled || typeof pi.on !== "function") return;
  pi.on("context", (event) => {
    try {
      const result = trimHistory(event.messages, config);
      if (result.messages === (event.messages as unknown[])) return undefined;
      return { messages: result.messages as typeof event.messages };
    } catch {
      return undefined;
    }
  });
}
