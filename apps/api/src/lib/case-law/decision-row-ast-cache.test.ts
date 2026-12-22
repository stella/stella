import { panic } from "better-result";
import { expect, test } from "bun:test";

import type { DocumentAst } from "@stll/legal-ast/document-ast";
import { rejectionOf } from "@stll/property-testing/rejection";

import { createSafeId } from "@/api/lib/branded-types";
import { createDecisionRowAstCache } from "@/api/lib/case-law/decision-row-ast-cache";
import { runWithQueryCounter } from "@/api/lib/db-query-counter";
import {
  remainingRequestBudgetMs,
  runWithinRequestLatencyBudget,
} from "@/api/lib/load/request-latency-budget";
import {
  currentReadWork,
  recordDbResult,
} from "@/api/lib/observability/request-work";

const decisionId = createSafeId<"caseLawDecision">();

const astFor = (text: string): DocumentAst => ({
  version: 1,
  source: { system: "test", documentId: "decision", webUrl: "", printUrl: "" },
  metadata: {
    caseNumber: null,
    court: null,
    ecli: null,
    decisionDate: null,
    decisionType: null,
    keywords: [],
    statutes: [],
  },
  blocks: [
    {
      id: "p1",
      anchorId: "p1",
      type: "paragraph",
      inlines: [{ type: "text", text }],
      plainText: text,
    },
  ],
});

test("database document windows transfer and parse no AST after their live version is cached", async () => {
  for (const scale of [1, 10]) {
    const cache = createDecisionRowAstCache({ maxBytes: 8 * 1024 * 1024 });
    const document = astFor("reasoning ".repeat(4000 * scale));
    let reads = 0;
    const read = async () => {
      reads++;
      recordDbResult([{ documentAst: document }]);
      return document;
    };
    const first = await runWithQueryCounter(async () => {
      const ast = await cache({
        documentId: decisionId,
        key: "decision/update-1",
        read,
      });
      expect(currentReadWork()?.dbResultBytes).toBeGreaterThan(4000 * scale);
      expect(currentReadWork()?.astParses).toBe(1);
      return ast;
    });
    await runWithQueryCounter(async () => {
      const cached = await cache({
        documentId: decisionId,
        key: "decision/update-1",
        read,
      });
      expect(currentReadWork()?.dbResultBytes).toBe(0);
      expect(cached).toBe(first);
      expect(currentReadWork()?.astParses).toBe(0);
      expect(currentReadWork()?.cacheHits).toBe(1);
    });
    expect(reads).toBe(1);
    expect(Object.isFrozen(first?.blocks)).toBe(true);
    await cache({ documentId: decisionId, key: "decision/update-2", read });
    expect(reads).toBe(2);
  }
});

test("a rejected row payload query is retried", async () => {
  const cache = createDecisionRowAstCache({ maxBytes: 1024 * 1024 });
  let reads = 0;
  const read = async () => {
    reads++;
    await Promise.resolve();
    return astFor("body");
  };
  const rejection = await rejectionOf(
    cache({
      documentId: decisionId,
      key: "v2",
      read: async () => {
        throw new Error("database unavailable");
      },
    }),
  );
  expect(rejection).toBeInstanceOf(Error);
  expect(String(rejection)).toContain("database unavailable");
  expect(
    await cache({ documentId: decisionId, key: "v2", read }),
  ).not.toBeNull();
  expect(reads).toBe(1);
});

test("a row AST larger than the budget is never retained", async () => {
  const cache = createDecisionRowAstCache({ maxBytes: 4096 });
  let reads = 0;
  const read = async () => {
    reads++;
    return astFor("x".repeat(10_000));
  };
  await cache({ documentId: decisionId, key: "oversized", read });
  await cache({ documentId: decisionId, key: "oversized", read });
  expect(reads).toBe(2);
});

/** One request's call, with its own budget. */
const inScope = async <T>(budgetMs: number, fn: () => Promise<T>) =>
  await runWithinRequestLatencyBudget(
    { label: "read_case_law_decision", budgetMs },
    fn,
  );

test("concurrent misses of one row each read it within their own deadline, and it is held once", async () => {
  const cache = createDecisionRowAstCache({ maxBytes: 8 * 1024 * 1024 });
  const document = astFor("reasoning");
  const gate = Promise.withResolvers<undefined>();
  const budgets: number[] = [];
  const read = async () => {
    budgets.push(
      remainingRequestBudgetMs() ?? panic("read ran outside a request"),
    );
    await gate.promise;
    return document;
  };
  const options = { documentId: decisionId, key: "decision/update-1", read };

  const first = inScope(60_000, async () => await cache(options));
  const second = inScope(30_000, async () => await cache(options));
  gate.resolve(undefined);

  expect(await first).toEqual(document);
  expect(await second).toEqual(document);
  expect(budgets).toHaveLength(2);
  expect(budgets[0]).toBeGreaterThan(30_000);
  expect(budgets[1]).toBeLessThanOrEqual(30_000);
  // The second store replaced the first: one row's bytes, as a single store
  // holds.
  const single = createDecisionRowAstCache({ maxBytes: 8 * 1024 * 1024 });
  await single({
    ...options,
    read: async () => await Promise.resolve(document),
  });
  expect(cache.heldBytes()).toBe(single.heldBytes());
  expect(cache.heldBytes()).toBeGreaterThan(0);
  // A hit reads nothing.
  await cache(options);
  expect(budgets).toHaveLength(2);
});
