/**
 * What counts as stand-in code, and where it is allowed. The scanner (stubScan.ts) reads
 * whole trees with it.
 *
 * pi-delivery: allow-stub-text
 */

/** A file carrying this marker may describe stand-ins, as this one does. */
export const ALLOW_STUB_TEXT = "pi-delivery: allow-stub-text";

/** Extensions of source files. */
export const CODE_EXTENSIONS =
  "py pyi ts tsx mts cts js mjs cjs jsx go rs scala sc java kt kts rb php cs c cc cpp h hpp swift vue svelte".split(
    " ",
  );

/** Tests, fixtures and files named as test doubles. Match against a path relative to the project. */
const TEST_PATH =
  /(^|\/)(tests?|__tests__|spec|specs|e2e|fixtures?|testdata|test_data|testing|testutils?|mocks?|__mocks__|fakes?|stubs?|\.storybook)(\/|$)|(^|\/)(test_[^/]*|[^/]*_test\.[a-z]+|[^/]*\.(test|spec|stories)\.[a-z]+|conftest\.py|(mock|fake|stub)s?_[^/]*|[^/]*_(mock|fake|stub)s?\.[a-z]+)$/i;

export function isTestPath(path: string): boolean {
  return TEST_PATH.test(path);
}

/**
 * Text that declares itself a stand-in for real behaviour. Deliberately about
 * self-description ("Stub denoise module", "returns all peaks as kept", "mock for now"), not
 * about any use of the word: a "gRPC stub for the billing service", `mockito`, a `MockServer` import or `const dummy = 1` do not match.
 */
const SELF_DESCRIPTION: RegExp[] = [
  /\b(stub|stubbed|mock|mocked|fake|dummy)\b(?! service worker)(?:(?!\b(?:for (?!now)|to |of |timers?\b))[^\n;=(){}.,|]){0,40}\b(module|implementation|impl|function|backend|engine|service|response|result|for now|compat(ibility)?)\b/gi,
  /\b(for now|temporar(y|ily)|until (the )?real)\b[^\n]{0,40}\b(stub|mock|fake|hard-?coded?|dummy)\b/gi,
  /__version__\s*=\s*["'][^"']*-(stub|mock|fake)["']/gi,
  /\breturns? (all|every) [a-z ]{0,20}\bas kept\b/gi,
];
/** "remove the stub implementation", "no mock backend": text about not having one. */
const ABOUT_REMOVAL =
  /\b(remov(e|es|ed|ing)|replac(e|es|ed|ing)|delet(e|es|ed|ing)|drop(s|ped|ping)?|without|not|never|no|instead of|no longer)\s+(a|an|any|the|this|that|our|old)?\s*$/i;

/** The words that describe a stand-in, or null. */
export function stubMarker(text: string): string | null {
  if (text.includes(ALLOW_STUB_TEXT)) return null;
  for (const re of SELF_DESCRIPTION) {
    for (const m of text.matchAll(re)) {
      if (ABOUT_REMOVAL.test(text.slice(Math.max(0, m.index - 30), m.index))) continue;
      return m[0].slice(0, 120);
    }
  }
  return null;
}
