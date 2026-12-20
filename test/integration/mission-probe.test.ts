import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { observeChatRequests } from "../../src/orchestration/missionProbe.ts";
test("counter ignores unrelated real HTTP requests and detaches", async (t) => {
  const server = createServer((_, res) => res.end());
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const counter = observeChatRequests();
  try {
    const res = await fetch(`http://127.0.0.1:${address.port}/v1/chat/completions`, { method: "POST" });
    await res.text();
    assert.equal(counter.count(), 0);
  } finally {
    assert.equal(counter.close(), true);
  }
});
