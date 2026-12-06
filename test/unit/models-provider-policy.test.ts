/**
 * Gateway-only provider policy: the pure decisions. File and command behaviour is
 * covered end to end in test/integration/models-provider-policy.test.ts.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ALLOWED_PROVIDER_HOSTS_ENV,
  DEFAULT_ALLOWED_PROVIDER_HOSTS,
  describeProviderPolicy,
  planProviderPolicy,
  resolveProviderPolicy,
  screenCanonicalProviders,
} from "../../src/models/providerPolicy.ts";

const SECRET = "sk-do-not-echo-me";

test("default policy allows only the metabolomics gateway", () => {
  assert.deepEqual([...DEFAULT_ALLOWED_PROVIDER_HOSTS], ["llm.metabolomics.us"]);
  assert.deepEqual(resolveProviderPolicy({}).allowedHosts, ["llm.metabolomics.us"]);
  assert.deepEqual(resolveProviderPolicy({ [ALLOWED_PROVIDER_HOSTS_ENV]: " A.example , b.example " }).allowedHosts, [
    "a.example",
    "b.example",
  ]);
});

test("planProviderPolicy flags other hosts, missing and invalid URLs, and reports hosts only", () => {
  const config = {
    providers: {
      metabolomics: { baseUrl: "https://LLM.metabolomics.us/v1", models: [] },
      "paiton-local": { baseUrl: `http://user:${SECRET}@10.0.0.5:8000/v1?key=${SECRET}`, models: [] },
      builtin: { models: [] },
      broken: { baseUrl: "not a url" },
    },
    extra: { keep: true },
  };
  const plan = planProviderPolicy(config, resolveProviderPolicy({}));
  assert.deepEqual(Object.keys(plan.next.providers ?? {}), ["metabolomics"]);
  assert.deepEqual(plan.next.extra, { keep: true });
  assert.deepEqual(
    plan.violations.map((v) => v.providerId),
    ["paiton-local", "builtin", "broken"],
  );
  assert.ok(!JSON.stringify(plan.violations).includes(SECRET));
  assert.equal(planProviderPolicy(config, { allowedHosts: ["*"] }).next, config);
});

test("hosts are normalised: case, IPv6 brackets and trailing dots", () => {
  const config = {
    providers: {
      v6: { baseUrl: "http://[::1]:8000/v1" },
      fq: { baseUrl: "https://LLM.metabolomics.us./v1" },
    },
  };
  for (const allowed of [
    ["::1", "llm.metabolomics.us"],
    ["[::1]", "LLM.metabolomics.us."],
  ]) {
    assert.deepEqual(planProviderPolicy(config, { allowedHosts: allowed }).violations, []);
  }
  assert.deepEqual(resolveProviderPolicy({ [ALLOWED_PROVIDER_HOSTS_ENV]: "[::1], Host.example." }).allowedHosts, [
    "::1",
    "host.example",
  ]);
});

test("describeProviderPolicy is empty when compliant and names hosts only otherwise", () => {
  const policy = resolveProviderPolicy({});
  assert.deepEqual(describeProviderPolicy([], policy, false), []);
  const lines = describeProviderPolicy([{ providerId: "flint", host: "localhost" }], policy, true);
  assert.match(lines[0] ?? "", /would remove 1 provider\(s\) outside llm\.metabolomics\.us: flint \(localhost\)/);
  assert.match(lines[1] ?? "", new RegExp(ALLOWED_PROVIDER_HOSTS_ENV));
  assert.match(
    describeProviderPolicy([{ providerId: "flint", host: "localhost" }], policy, false)[0] ?? "",
    /removed 1/,
  );
});

test("screenCanonicalProviders refuses providers outside the policy and keeps the rest", () => {
  const canonical = {
    providers: {
      gateway: { baseUrl: "https://llm.metabolomics.us/v1" },
      rogue: { baseUrl: "http://localhost:8000/v1" },
    },
  };
  const screened = screenCanonicalProviders(canonical, resolveProviderPolicy({}));
  assert.deepEqual(Object.keys(screened.canonical.providers), ["gateway"]);
  assert.deepEqual(screened.refused, [{ providerId: "rogue", host: "localhost" }]);
  assert.equal(Object.keys(screenCanonicalProviders(canonical, { allowedHosts: ["*"] }).canonical.providers).length, 2);
});
