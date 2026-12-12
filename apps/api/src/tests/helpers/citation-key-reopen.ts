import { expect } from "bun:test";

import type { SafeId } from "@/api/lib/branded-types";
import {
  claimNextKeyReopen,
  drainKeyReopenPage,
} from "@/api/lib/case-law/citation-key-reopen-drain";
import { testTransaction } from "@/api/tests/helpers/test-transaction";

export async function drainTestCitationKeyReopens(database: {
  transaction: <T>(
    work: (tx: Parameters<typeof testTransaction>[0]) => Promise<T>,
  ) => Promise<T>;
}) {
  const citationIds: SafeId<"caseLawCitation">[] = [];
  for (let pages = 0; ; pages += 1) {
    const claim = await database.transaction(async (tx) =>
      claimNextKeyReopen(testTransaction(tx)),
    );
    if (claim === null) {
      return { reopened: citationIds.length, citationIds, queuedHosts: 0 };
    }
    expect(pages).toBeLessThan(1000);
    const result = await database.transaction(async (tx) =>
      drainKeyReopenPage(testTransaction(tx), claim, { size: 50 }),
    );
    if (result.type !== "paged") {
      return expect.unreachable(
        `Unexpected key reopen outcome: ${result.type}`,
      );
    }
    citationIds.push(...result.citationIds);
  }
}
