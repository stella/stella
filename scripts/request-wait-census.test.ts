import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import { compareCodeUnit } from "@stll/collation";
import { repoRelativePath } from "@stll/portable-path";

import { EDGE_RESPONSE_LIMIT_MS } from "../apps/api/src/lib/request-time-limits.ts";
import {
  parseSource,
  staticPropertyName,
  walk,
} from "../packages/scripts/src/syntax-tree.ts";
import {
  createRequestWaitCensus,
  type RequestWait,
} from "./request-wait-census.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const API_ROOT = path.join(REPO_ROOT, "apps/api/src");
const WEB_ROOT = path.join(REPO_ROOT, "apps/web/src");

/** What the web and the CLI wait for a route that declares nothing. */
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

/** Tools run inside a conversation's own run, never inside one request. */
const NOT_FOLLOWED = ["mcp/", "handlers/chat/tools/"];

/**
 * Shared modules whose limit is a ceiling for the largest object or the
 * slowest provider; the request around them keeps its own, shorter one.
 */
const TRANSPORT_CEILINGS: ReadonlySet<string> = new Set([
  "handlers/chat/upload-files.ts",
  "lib/document-translation/ai.ts",
  "lib/entities/create-from-buffer.ts",
  "lib/entity-versions/create-entity-version-from-buffer.ts",
  "lib/file-delivery/store.ts",
  "lib/files/existing-object.ts",
  "lib/openai-compatible/transport.ts",
  "lib/s3.ts",
]);

/** The same ceiling, named by a handler that reads a stored file itself. */
const TRANSPORT_CEILING_NAME = "#OBJECT_READ_TIMEOUT_MS";

/** Handlers that answer first and go on in a stream or a background run. */
const ANSWERS_BEFORE_WORK: ReadonlySet<string> = new Set([
  "handlers/case-law/analysis/generate.ts",
  "handlers/case-law/research/answers-run.ts",
  "handlers/chat/send-message.ts",
  "handlers/document-reviews/propose-positions-stream.ts",
  "handlers/library/editions/create.ts",
  "handlers/library/editions/readings/create.ts",
  "handlers/library/imports/create.ts",
  "handlers/sanctions/search.ts",
]);

/**
 * Handlers that hold one request longer than the network edge does. Each is
 * waiting to become a background run. The list only shrinks: new work of this
 * length starts as a run.
 */
const LONGER_THAN_THE_EDGE: readonly string[] = [
  "handlers/bilingual-translations/prepare.ts",
  "handlers/contacts/business-registries/filings/deliveries/create.ts",
  "handlers/dictation/member-recording-cleanup.ts",
  "handlers/dictation/recording-cleanup.ts",
  "handlers/document-reviews/propose-positions.ts",
  "handlers/documents/compare.ts",
  "handlers/library/imports/uploads/commits/create.ts",
  "handlers/library/imports/uploads/previews/create.ts",
  "handlers/lists/verifications/claim-rechecks/bulk/create.ts",
  "handlers/lists/verifications/claim-rechecks/create.ts",
  "handlers/sharepoint/links/create.ts",
  "handlers/sharepoint/links/push.ts",
  "handlers/skills/drafts/generate.ts",
  "handlers/skills/from-chat/draft.ts",
  "handlers/skills/proposals/from-comments/create.ts",
  "handlers/skills/proposals/suggest-improvements/create.ts",
  "handlers/workspaces/generate-bounding-boxes.ts",
];

/** One wait per page or per part of a file, one after another. */
const REPEATS_ITS_WAIT: ReadonlySet<string> = new Set([
  "handlers/sharepoint/links/create.ts",
  "handlers/workspaces/generate-bounding-boxes.ts",
]);

const census = createRequestWaitCensus({
  root: API_ROOT,
  alias: "@/api/",
  stopAt: NOT_FOLLOWED,
});

const reached = [...new Bun.Glob("handlers/**/*routes.ts").scanSync(API_ROOT)]
  .flatMap((table) => census.handlersOf(path.join(API_ROOT, table)))
  .map((file) => ({
    handler: repoRelativePath(API_ROOT, file),
    ...census.waitsOf(file),
  }));

const isTransport = ({ file, site }: RequestWait) =>
  TRANSPORT_CEILINGS.has(file) || site.endsWith(TRANSPORT_CEILING_NAME);

const handlers = reached
  .filter(({ handler }) => !ANSWERS_BEFORE_WORK.has(handler))
  .map(({ handler, waits, declaredMs }) => ({
    handler,
    declaredMs,
    longest: waits
      .filter((wait) => !isTransport(wait))
      .toSorted((left, right) => right.ms - left.ms)
      .at(0),
  }));

test("every exemption still covers a wait longer than the default", () => {
  const long = reached.flatMap(({ handler, waits }) =>
    waits
      .filter(({ ms }) => ms > DEFAULT_REQUEST_TIMEOUT_MS)
      .map((wait) => ({ handler, wait })),
  );
  const files = new Set(long.map(({ wait }) => wait.file));
  const early = new Set(
    long.filter(({ wait }) => !isTransport(wait)).map(({ handler }) => handler),
  );
  expect({
    ceilings: [...TRANSPORT_CEILINGS].filter((file) => !files.has(file)),
    answers: [...ANSWERS_BEFORE_WORK].filter((file) => !early.has(file)),
  }).toEqual({ ceilings: [], answers: [] });
});

test("a handler that can outlast the default wait declares how long to wait", () => {
  const undeclared = handlers.flatMap(({ handler, declaredMs, longest }) =>
    longest === undefined ||
    LONGER_THAN_THE_EDGE.includes(handler) ||
    longest.ms <= (declaredMs ?? DEFAULT_REQUEST_TIMEOUT_MS)
      ? []
      : [`${handler} waits ${String(longest.ms)} ms at ${longest.site}`],
  );
  expect(
    undeclared,
    "set requestTimeoutMs: requestTimeoutFor(<the handler's limit>)",
  ).toEqual([]);
});

test("no further handler holds a request longer than the network edge", () => {
  const longer = new Set(
    handlers.flatMap(({ handler, declaredMs = 0, longest }) =>
      REPEATS_ITS_WAIT.has(handler) ||
      Math.max(declaredMs, longest?.ms ?? 0) > EDGE_RESPONSE_LIMIT_MS
        ? [handler]
        : [],
    ),
  );
  expect(
    [...longer].toSorted(compareCodeUnit),
    "longer work is a background run; take a handler off the list once it is one",
  ).toEqual(LONGER_THAN_THE_EDGE);
});

test("a call of the web client states its limit where the client reads it", () => {
  const misplaced = [...new Bun.Glob("**/*.{ts,tsx}").scanSync(WEB_ROOT)]
    .filter((file) => !/\.test\.tsx?$/u.test(file))
    .flatMap((file) => {
      const text = readFileSync(path.join(WEB_ROOT, file), "utf-8");
      if (!/fetch:\s*\{[^}]*AbortSignal\.timeout/u.test(text)) {
        return [];
      }
      const source = parseSource(file, text);
      const found: string[] = [];
      walk(source.program, (node, ancestors) => {
        if (
          node.type === "Property" &&
          ancestors.at(-1)?.type === "ObjectExpression" &&
          staticPropertyName(node) === "signal" &&
          text.slice(node.value.start).startsWith("AbortSignal.timeout(")
        ) {
          const holder = ancestors.at(-2);
          if (
            holder?.type === "Property" &&
            staticPropertyName(holder) === "fetch"
          ) {
            found.push(`${file}:${String(source.locate(node.start).line)}`);
          }
        }
      });
      return found;
    });
  expect(
    misplaced,
    "a signal cannot lengthen the client's own limit; use fetch: { timeoutMs }",
  ).toEqual([]);
});
