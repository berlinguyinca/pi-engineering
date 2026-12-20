import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "playwright/test";

test("isolated Pi reads an explicit input and returns its exact value", async () => {
  test.setTimeout(180000);
  const dir = mkdtempSync(join(tmpdir(), "nightly-input-"));
  try {
    const nonce = crypto.randomUUID();
    writeFileSync(join(dir, "public.txt"), nonce);
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        resolve("scripts/nightly-worker.ts"),
        nonce,
        "Use the read tool to read public.txt and reply with exactly its contents on one line.",
        "public.txt",
      ],
      { cwd: dir, timeout: 160000 },
    );
    expect(stdout.trim()).toBe(nonce);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
