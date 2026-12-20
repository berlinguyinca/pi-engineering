import { expect, test } from "playwright/test";
import { runRoomCommand } from "../../src/runtime/herdr/roomClient.ts";

test("retired room chat gives local guidance without needing a Herdr configuration", async () => {
  const result = await runRoomCommand("--room other SAY private-message", {
    agentDir: test.info().outputPath("empty"),
  });
  expect(result.level).toBe("warning");
  expect(result.text).toContain("AGAR");
  expect(result.text).not.toContain("private-message");
});
