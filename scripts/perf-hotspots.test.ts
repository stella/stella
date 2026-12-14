import { describe, expect, test } from "bun:test";

import { scanSourceMultiSafeDb } from "./perf-hotspots";

describe("scanSourceMultiSafeDb", () => {
  test("counts safeDb, resultTx, and abortableTx openings inside handler wrappers", () => {
    const source = `
      export const listItems = createSafeHandler(async ({ safeDb }) => {
        await safeDb(async (tx) => tx.select());
        await abortableTx(safeDb, async (tx) => tx.select());
      });

      export const adminTask = createSafeRootHandler(async ({ safeDb }) => {
        await resultTx(safeDb, async (tx) => tx.select());
        await safeDb(async (tx) => tx.select());
        await abortableTx((safeDb), async (tx) => tx.select());
      });
    `;

    expect(scanSourceMultiSafeDb(source, "sample.ts")).toEqual([
      { file: "sample.ts", handler: "listItems", safeDbCalls: 2 },
      { file: "sample.ts", handler: "adminTask", safeDbCalls: 3 },
    ]);
  });

  test("ranks named arrow and function helpers outside handler wrappers, including satisfies/resultTx-only helpers", () => {
    const source = `
      const loadHelperArrow = (async ({ safeDb }: { safeDb: unknown }) => {
        await resultTx(safeDb, async () => 1);
        await resultTx(safeDb, async () => 2);
      }) satisfies (args: { safeDb: unknown }) => Promise<void>;

      export async function loadHelperDecl(safeDb: unknown) {
        await safeDb(async () => 1);
        await abortableTx(safeDb, async () => 2);
        await resultTx(safeDb, async () => 3);
      }

      const singleCallHelper = async (safeDb: unknown) => {
        await safeDb(async () => 1);
      };
    `;

    expect(scanSourceMultiSafeDb(source, "helpers.ts")).toEqual([
      { file: "helpers.ts", handler: "loadHelperArrow", safeDbCalls: 2 },
      { file: "helpers.ts", handler: "loadHelperDecl", safeDbCalls: 3 },
    ]);
  });

  test("preserves nested handler wrapper boundaries inside factories", () => {
    const source = `
      export const makeHandlers = () => ({
        first: createSafeHandler(async ({ safeDb }) => {
          await safeDb(async () => 1);
        }),
        second: createSafeHandler(async ({ safeDb }) => {
          await safeDb(async () => 2);
        }),
        heavy: createSafeHandler(async ({ safeDb }) => {
          await safeDb(async () => 3);
          await abortableTx(safeDb, async () => 4);
        }),
      });
    `;

    expect(scanSourceMultiSafeDb(source, "factory.ts")).toEqual([
      { file: "factory.ts", handler: "heavy", safeDbCalls: 2 },
    ]);
  });

  test("counts nested callback openings under the enclosing scope without double-counting", () => {
    const source = `
      export const loadBillingDraftContext = async ({ safeDb }: { safeDb: unknown }) =>
        await Result.gen(async function* () {
          const loadNested = async () => {
            await safeDb(async () => 1);
            await safeDb(async () => 2);
          };
          await loadNested();
          await resultTx(safeDb, async () => 3);
        });
    `;

    expect(scanSourceMultiSafeDb(source, "nested.ts")).toEqual([
      {
        file: "nested.ts",
        handler: "loadBillingDraftContext",
        safeDbCalls: 3,
      },
    ]);
  });

  test("ignores non-safeDb transaction helpers and member safeDb calls", () => {
    const source = `
      export const notHotspot = async (otherDb: unknown, obj: { safeDb: (fn: () => void) => void }) => {
        await resultTx(otherDb, async () => 1);
        await abortableTx(otherDb, async () => 2);
        obj.safeDb(() => {});
        obj.safeDb(() => {});
      };
    `;

    expect(scanSourceMultiSafeDb(source, "negative.ts")).toEqual([]);
  });
});
