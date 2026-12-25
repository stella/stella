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

test("rejects an address of another site, which asks for one by itself", async () => {
  expect(
    await lintSingleRule(
      RULE,
      [
        'const a = () => redirect({ href: "https://a.example/" });',
        'const b = () => redirect({ href: "//b.example/" });',
        "const c = (path) => redirect({ href: `https://c.example/$" +
          "{path}` });",
        'const D = "https://d.example/";',
        "const d = () => redirect({ href: D });",
        'const e = () => redirect({ href: " https://e.example/" });',
      ].join("\n"),
    ),
  ).toEqual([1, 2, 3, 5, 6]);
});

/** A value in a template of the linted source. */
const VALUE = ["$", "{value}"].join("");

test("rejects an address whose start only the browser knows", async () => {
  expect(
    await lintSingleRule(
      RULE,
      [
        `const a = (value) => redirect({ href: \`${VALUE}/a\` });`,
        `const b = (value) => redirect({ href: \`/b/${VALUE}\` });`,
        `const c = (value) => redirect({ href: \` ${VALUE}/c\` });`,
      ].join("\n"),
    ),
  ).toEqual([1, 3]);
});

test("follows options through a variable, a spread and a helper", async () => {
  expect(
    await lintSingleRule(
      RULE,
      [
        'const kept = { to: "/a", reloadDocument: true };',
        "const a = () => redirect(kept);",
        "const b = () => redirect({ ...kept, throw: true });",
        'const c = () => ({ to: "/c", reloadDocument: true });',
        "const d = (flag) => {",
        "  const options = { reloadDocument: flag };",
        "  return redirect({ ...options, throw: true });",
        "};",
      ].join("\n"),
    ),
  ).toEqual([1, 4, 6]);
});

test("knows a redirect under another import name", async () => {
  expect(
    await lintSingleRule(
      RULE,
      [
        'import { redirect as leave } from "@tanstack/react-router";',
        'const a = () => leave({ href: "https://a.example/" });',
        'const b = (flag) => leave({ to: "/b", reloadDocument: flag });',
      ].join("\n"),
    ),
  ).toEqual([2, 3]);
});

test("allows a redirect in the page and a navigation a person starts", async () => {
  expect(
    await lintSingleRule(
      RULE,
      [
        'const a = () => redirect({ to: "/a", replace: true });',
        'const b = async () => await navigate({ to: "/b", reloadDocument: true });',
        "const c = (handoff) => redirect({ ...handoff.options, throw: true });",
        'const d = () => redirect({ to: "/d", reloadDocument: false });',
        'const e = () => redirect({ href: "/e?next=https://e.example/" });',
        "const f = (reloadDocument) => ({ reloadDocument });",
      ].join("\n"),
    ),
  ).toEqual([]);
});
