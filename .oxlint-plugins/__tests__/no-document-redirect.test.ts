import { expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule.ts";

const RULE = "no-document-redirect";

test("rejects a redirect that asks for a new document", async () => {
  expect(
    await lintSingleRule(
      RULE,
      [
        'const a = () => redirect({ href: "/a", reloadDocument: true });',
        'const b = () => { throw router.redirect({ to: "/b", "reloadDocument": true }); };',
        'const c = (reloadDocument) => redirect({ to: "/c", reloadDocument });',
      ].join("\n"),
    ),
  ).toEqual([1, 2, 3]);
});

test("allows a redirect in the page and a navigation a person starts", async () => {
  expect(
    await lintSingleRule(
      RULE,
      [
        'const a = () => redirect({ to: "/a", replace: true });',
        'const b = async () => await navigate({ to: "/b", reloadDocument: true });',
        "const c = (handoff) => redirect({ ...handoff.options, throw: true });",
      ].join("\n"),
    ),
  ).toEqual([]);
});
