import { channel } from "node:diagnostics_channel";

export const missionGateway = "https://llm.metabolomics.us/v1";
const endpoint = new URL(`${missionGateway}/chat/completions`);
export async function probeMissionRoute(model: string, key: string, timeoutMs: number) {
  const started = performance.now();
  let status: number | null = null;
  let ready = false;
  let failure: string | undefined;
  try {
    const res = await fetch(endpoint, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify({ model, messages: [{ role: "user", content: "Reply OK" }], max_tokens: 128 }),
    });
    status = res.status;
    if (res.ok) {
      const body = (await res.json()) as { choices?: { message?: { content?: unknown } }[] };
      const content = body.choices?.[0]?.message?.content;
      ready = typeof content === "string" && content.trim().length > 0;
    } else {
      failure = "http";
      await res.body?.cancel();
    }
  } catch (error) {
    failure =
      error instanceof Error && error.name === "TimeoutError" ? "timeout" : status === null ? "transport" : "response";
  }
  return {
    ready,
    status,
    failure: ready ? undefined : (failure ?? "empty"),
    elapsedMs: Math.round(performance.now() - started),
  };
}
// This counter sees in-process Undici requests only. Keep neither headers nor payloads.
export function observeChatRequests() {
  const ch = channel("undici:request:create");
  let count = 0;
  const listener = (event: unknown) => {
    const req = (event as { request?: { origin?: unknown; method?: unknown; path?: unknown } } | null)?.request;
    if (req?.origin === endpoint.origin && req.method === "POST" && req.path === endpoint.pathname) count++;
  };
  ch.subscribe(listener);
  return { count: () => count, close: () => ch.unsubscribe(listener) };
}
