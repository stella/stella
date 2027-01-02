import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import * as v from "valibot";

import {
  legalResolveResponseSchema,
  WORDING_MISS,
} from "@stll/api-contract/legal-resolve";
import {
  locator,
  type Node,
  type ObjectExpression,
  parseSource,
  walk,
} from "@stll/scripts/src/syntax-tree";

import { LEGAL_RESOLVE_PROJECTION } from "@/api/lib/chat/legal-verification-projections";
import { READ_STATUTE_PROVISIONS_PROJECTION } from "@/api/lib/chat/legislation-result-projections";
import { legalNotFoundResponseSchema } from "@/api/lib/search/public-error-response";

import {
  undeterminedWordingMessage,
  wordingBasis,
  wordingCheck,
  wordingMiss,
} from "./legal-answer-basis";
import {
  PROVISION_READ_STATUSES,
  PROVISION_STATUS,
} from "./legislation-provision-vocabulary";

const scope = "CZ/2012/89";
const asOf = "2013-01-01";
const basis = wordingBasis({ scope, asOf });

test("each negative resolve and provision answer requires its read basis", () => {
  const absent = legalResolveResponseSchema.options[1];
  for (const reason of absent.entries.reason.options) {
    const answer = { status: "not_found", reason };
    expect(v.is(legalResolveResponseSchema, { ...answer, basis })).toBe(true);
    expect(v.is(legalResolveResponseSchema, answer)).toBe(false);
    expect(v.is(LEGAL_RESOLVE_PROJECTION, answer)).toBe(false);
    expect(v.is(LEGAL_RESOLVE_PROJECTION, { ...answer, basis })).toBe(true);
    const http = { reason, message: "No matching wording" };
    expect(v.is(legalNotFoundResponseSchema, http)).toBe(false);
    expect(v.is(legalNotFoundResponseSchema, { ...http, basis })).toBe(true);
  }
  const provision = READ_STATUTE_PROVISIONS_PROJECTION.entries.items.item;
  expect(provision.options).toHaveLength(PROVISION_READ_STATUSES.length);
  for (const status of PROVISION_READ_STATUSES) {
    if (status === PROVISION_STATUS.found) {
      continue;
    }
    const reasons =
      status === PROVISION_STATUS.uncoveredDate
        ? Object.values(WORDING_MISS)
        : [undefined];
    for (const reason of reasons) {
      const answer = {
        status,
        message: "No matching wording",
        ...(status === PROVISION_STATUS.invalid
          ? { index: 0, issues: [] }
          : { eli: scope, anchor: "par_1" }),
        ...(reason === undefined ? {} : { reason }),
      };
      expect(v.is(provision, { ...answer, basis })).toBe(true);
      expect(v.is(provision, answer)).toBe(false);
    }
  }
});

test("row status never changes a stored date boundary", () => {
  const read = {
    scope,
    asOf,
    previousEndExclusive: "2012-01-01",
    nextStart: null,
    sourceDocument: "record",
  };
  const flagged = { ...read, repeal: "record" };
  expect(wordingMiss(flagged).reason).toBe(WORDING_MISS.afterLast);
  expect(wordingMiss(read).reason).toBe(WORDING_MISS.afterLast);
});

test("original and undated texts never certify a dated wording", () => {
  const row = {
    versionValidFrom: null,
    versionValidTo: null,
    windowDisposition: "effective",
  } as const;
  expect(wordingCheck({ ...row, expressionKind: "consolidation" }, asOf)).toBe(
    "date_unchecked",
  );
  expect(wordingCheck({ ...row, expressionKind: "unversioned" }, asOf)).toBe(
    "date_unchecked",
  );
  expect(wordingCheck({ ...row, expressionKind: "promulgated" }, asOf)).toBe(
    "original_wording",
  );
});

// The general HTTP and MCP transports also carry unrelated resource errors.
// Check their use at legal call sites, including newly added handlers.
const missingBasis = (path: string, source: string) => {
  const { program } = parseSource(path, source);
  const locate = locator(source);
  const textOf = (node: Node) => source.slice(node.start, node.end);
  // A computed key reads with its brackets, so it never matches a plain name.
  const keyText = (property: ObjectExpression["properties"][number]) => {
    if (property.type === "SpreadElement") {
      return undefined;
    }
    return property.computed
      ? `[${textOf(property.key)}]`
      : textOf(property.key);
  };
  const buildsBasis = (node: Node) =>
    node.type === "CallExpression" &&
    [
      "statuteRefusal",
      "documentMiss",
      "provisionMiss",
      "structureMiss",
    ].includes(textOf(node.callee));
  const violations: string[] = [];
  const report = (node: Node) =>
    violations.push(`${path}:${String(locate(node.start).line)}`);
  walk(program, (node) => {
    if (node.type === "CallExpression") {
      const call = textOf(node.callee);
      if (call === "notFoundResult") {
        report(node);
      }
      const status = node.arguments.at(0);
      if (call === "status" && status && textOf(status) === "404") {
        const argument = node.arguments.at(1);
        const body =
          argument?.type === "ChainExpression" ? argument.expression : argument;
        if (
          !body ||
          (!buildsBasis(body) &&
            !(
              body.type === "ObjectExpression" &&
              body.properties.some((p) =>
                p.type === "SpreadElement"
                  ? buildsBasis(p.argument)
                  : keyText(p) === "basis",
              )
            ))
        ) {
          report(node);
        }
      }
    }
    if (node.type === "ObjectExpression") {
      const keys = new Set(node.properties.map(keyText));
      for (const property of node.properties) {
        if (
          property.type !== "Property" ||
          property.kind !== "init" ||
          property.method ||
          property.shorthand ||
          property.value.type !== "Literal" ||
          typeof property.value.value !== "string"
        ) {
          continue;
        }
        const key = keyText(property);
        if (
          property.value.value === "not_found" &&
          (key === "code" || key === "status" || key === "type") &&
          !keys.has(key === "status" ? "basis" : "legalAnswer")
        ) {
          report(node);
        }
      }
    }
  });
  return violations;
};

test("legal handlers cannot emit bare transport or chat misses", async () => {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const violations: string[] = [];
  for (const pattern of [
    "handlers/legislation/**/*.ts",
    "handlers/legal-resolve/**/*.ts",
    "handlers/chat/tools/**/*.ts",
    "mcp/**/*.ts",
  ]) {
    for await (const path of new Bun.Glob(pattern).scan(root)) {
      if (
        path.includes(".test") ||
        path.includes("matter-links/") ||
        path.endsWith("/sitemap.ts")
      ) {
        continue;
      }
      const source = await Bun.file(root + path).text();
      if (
        path.startsWith("mcp/") &&
        !/legislation|statute|legal-resolve|law-citation|compat-corpus|compat-shared|decision-reader-tools|stella-tools-case-law-helpers/u.test(
          path,
        ) &&
        !/read_statute|resolve_law_citation|resolve_case_law_decision/u.test(
          source,
        )
      ) {
        continue;
      }
      if (!/not_found|notFoundResult|404/u.test(source)) {
        continue;
      }
      violations.push(...missingBasis(path, source));
    }
  }
  expect(violations).toEqual([]);
});

test("a fresh legal handler must state its evidence", () => {
  for (const body of [
    'status(404, { message: "Missing" })',
    'status(404, { ...missing(), message: "Missing" })',
    'structuredErrorResult({ code: "not_found", message: "Missing" })',
    'notFoundResult("Missing")',
    '{ status: "not_found", reason: "unknown_document" }',
  ]) {
    expect(
      missingBasis("fresh.ts", `export function read() { return ${body}; }`),
    ).toHaveLength(1);
  }
});

const APRIL = "2027-04-01";
test.each([
  [
    "a day another wording covers",
    "before_first_wording",
    [{ type: "from", date: APRIL }],
    true,
  ],
  [
    "an unmarked text beside a dated one",
    "wording_date_unknown",
    [
      { type: null, date: null },
      { type: "from", date: APRIL },
    ],
    true,
  ],
  [
    "a change without its date",
    "wording_date_unknown",
    [
      { type: "from", date: APRIL },
      { type: "from", date: null },
    ],
    false,
  ],
] as const)(
  "%s: the message suggests another day only where one can settle it",
  (_, reason, printed, suggested) => {
    const message = undeterminedWordingMessage({
      day: "2027-03-31",
      reason,
      printed,
    });
    expect(message.includes("Pass as_of")).toBe(suggested);
  },
);
