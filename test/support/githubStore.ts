import { LedgerGithubStore } from "../../src/github/ledgerStore.ts";
import { Ledger } from "../../src/ledger/Ledger.ts";

/** A GitHub record store on an in-memory ledger, and the id of the work its records belong to. */
export function githubWorld() {
  const ledger = Ledger.fromEvents([]);
  return { ledger, store: new LedgerGithubStore(ledger), workId: "WI-1" };
}
