import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { SOURCE_ABSENT_TEXT } from "@stll/case-law-ingestion-core/decision-text";
import { EMPTY_AST } from "@stll/legal-ast/document-types";
import { assertProperty } from "@stll/property-testing";

import { uohsCaption } from "@/api/tests/helpers/uohs-caption";

import {
  decisionBodyState,
  payloadCarriesDocument,
} from "./decision-body-state";
import { caseLawCanonicalPayload } from "./decision-payload";

test("a late caption cannot establish an incoming decision body on its own", () => {
  const payload = { ast: uohsCaption(), text: null, sections: null };
  expect(payloadCarriesDocument(payload)).toBe(false);
  expect(decisionBodyState(payload)).toEqual({
    type: "absent",
    reason: "empty",
  });
});

test("the canonical writer refuses publisher markers and error pages across sources", () => {
  for (const text of [
    ...SOURCE_ABSENT_TEXT.map((marker) => marker.text),
    "N/A",
    "N / A",
    "404 Not Found",
    "502 Bad Gateway",
    "<!DOCTYPE html><html><head><title>39 A 1/2026-35 - text</title></head><body>N/A</body></html>",
    "<html><title>503 Service Unavailable</title><body>Retry later</body></html>",
  ]) {
    expect(
      caseLawCanonicalPayload({
        fulltext: text,
        documentAst: EMPTY_AST,
      }).isErr(),
    ).toBe(true);
    expect(payloadCarriesDocument({ text, ast: null, sections: null })).toBe(
      false,
    );
  }
});

test("absence is distinct from a decision quoting a publisher marker", () => {
  for (const fulltext of [undefined, "", " \n\t "]) {
    const payload = caseLawCanonicalPayload({
      fulltext,
      documentAst: EMPTY_AST,
    }).unwrap();
    expect(decisionBodyState(payload)).toEqual({
      type: "absent",
      reason: "empty",
    });
    expect(payload.text).toBeNull();
  }
  const fulltext = "The words N/A and 404 Not Found were in the exhibit.";
  const payload = caseLawCanonicalPayload({
    fulltext,
    documentAst: EMPTY_AST,
  }).unwrap();
  expect(payload.text).toBe(fulltext);
  expect(payloadCarriesDocument(payload)).toBe(true);
});

const REASONS = [
  "Bad Request",
  "Unauthorized",
  "Forbidden",
  "Access denied",
  "Not Found",
  "Page not found",
  "Internal Server Error",
  "Bad Gateway",
  "Service Unavailable",
  "Gateway Timeout",
] as const;
const reason = fc
  .tuple(
    fc.constantFrom(...REASONS),
    fc.constantFrom("lower", "upper", "as-is"),
    fc.constantFrom("", "."),
  )
  .map(([text, casing, stop]) => {
    const cased = {
      lower: text.toLowerCase(),
      upper: text.toUpperCase(),
      "as-is": text,
    }[casing];
    return `${cased}${stop}`;
  });

test("a short body without a status code or a page shell is kept as printed", async () => {
  await assertProperty(
    "a short body without a status code or a page shell is kept as printed",
    fc.property(
      fc.oneof(reason, fc.constantFrom("None", "Null", "NONE", "null.")),
      (text) => {
        expect(
          payloadCarriesDocument({ text, ast: null, sections: null }),
        ).toBe(true);
      },
    ),
  );
});

const statusLine = fc
  .tuple(
    fc.constantFrom("", "HTTP ", "HTTP Error "),
    fc.constantFrom(400, 401, 403, 404, 410, 500, 502, 503, 504),
    fc.constantFrom(" ", " - ", ": ", ". "),
    reason,
  )
  .map(([prefix, code, gap, text]) => `${prefix}${code}${gap}${text}`);
const signature = fc.constantFrom(
  "nginx",
  "nginx/1.24.0",
  "openresty",
  "cloudflare",
  "Microsoft-IIS/10.0",
  "Apache/2.4.41 (Ubuntu)",
);

test("the canonical writer distinguishes long status pages from decisions quoting them", () => {
  const page = Array.from({ length: 12 }, () => "503 Service Unavailable").join(
    "\n",
  );
  const write = (fulltext: string) =>
    caseLawCanonicalPayload({ fulltext, documentAst: EMPTY_AST });
  expect(write(page).isErr()).toBe(true);
  const quoted = `${page}\nThe court considered the response in the exhibit.`;
  const retained = write(quoted).unwrap();
  expect(retained.text).toBe(quoted);
  expect(payloadCarriesDocument(retained)).toBe(true);
});

test("a server's default error page is refused as plain text or as a page shell", async () => {
  await assertProperty(
    "a server's default error page is refused as plain text or as a page shell",
    fc.property(
      statusLine,
      fc.array(fc.oneof(signature, statusLine, reason), { maxLength: 3 }),
      fc.constantFrom("\n", "\r\n", "\n\n"),
      reason,
      (status, rest, newline, title) => {
        for (const text of [
          [status, ...rest].join(newline),
          `<html><head><title>${title}</title></head><body>${status}</body></html>`,
        ]) {
          expect(
            decisionBodyState({ text, ast: null, sections: null }),
          ).toEqual({ type: "absent", reason: "error-page" });
        }
      },
    ),
  );
});
