# Managed AutoSpec registration

Set both `PI_AUTOSPEC_ENABLED=1` and `PI_AUTOSPEC_MANAGED_ENABLED=1` in a trusted controller. With either flag off, opening the adapter returns null without opening a store. The host provides the store, repository and owner. Do not let an incoming spec choose these values.

```ts
import { openManagedAutoSpec } from "./src/index.ts";

const owner = {ownerId: "controller", fencingToken: 7};
const managed = openManagedAutoSpec({store: "/data/pi/managed", repository: process.cwd(), owner});
if (managed) {
  const {adapter} = managed;
  const handle = await adapter.submit({
    owner, missionId: "parent", taskId: "review", request: "Review the documentation",
    baseSha: "HEAD", idempotencyKey: "review-v1"
  });
  if (!handle.accepted) throw Error(handle.reason);
  const {externalId} = handle;
  console.log(await adapter.observe(externalId, owner));
  await adapter.cancel(externalId, owner, "withdrawn");
}
```

Use a dedicated store with one controller process. Calls within the process serialize by absolute store path. Registration writes a mission and an isolated agent task to the external entry event stream in orchestration.jsonl. Use the same parent mission, key, spec and owner generation to recover a receipt after restart. Another generation cannot take over by replaying that key. The external entry's lease and recursion rules apply.

The returned executor submits work and waits for an external controller to drive it. Opening this adapter does not start a scheduler. Lifecycle status alone cannot verify a build, so use the project's normal verifier for stage evidence.

Run `npx playwright test test/e2e/autospec-store.spec.ts` to exercise registration, withdrawal and replay in separate processes.
