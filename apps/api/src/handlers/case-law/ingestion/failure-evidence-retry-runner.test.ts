import { panic, Result, TaggedError } from "better-result";
import { expect, test } from "bun:test";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

import {
  ADAPTER_KEYS,
  IMPORT_SOURCE_KEYS,
} from "@stll/case-law-ingestion-core/ingestion-constants";
import {
  RTF_RESIDUE_RULE_ID,
  SHARED_TEXT_RULE_CURRENT_VERSIONS,
  sharedTextRuleVersion,
} from "@stll/case-law-ingestion-core/shared-text-rule-identity";
import { rejectionOf } from "@stll/property-testing/rejection";
import { sha256Hex } from "@stll/sha256/bun";

import type { ScopedDb } from "@/api/db/safe-db-types";
import type { Transaction } from "@/api/db/types";
import { createSafeId } from "@/api/lib/branded-types";
import { runCitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import {
  EVIDENCE_RETRY_CLASS,
  EVIDENCE_RETRY_HOLD_REASON,
} from "@/api/lib/case-law/failure-evidence-retry-values";
import { lockCaseLawKeys } from "@/api/lib/db/aggregate-lock";
import { runTransactionAfter } from "@/api/lib/db/fenced-transaction";
import { withTestFetchInterceptor } from "@/api/tests/helpers/test-fetch";
import { transactionDouble } from "@/api/tests/helpers/test-transaction";

import { courtListenerRecord } from "./adapters/courtlistener/test-records";
import {
  guardRetainedFailureEvidenceCorpusDb,
  guardRetainedFailureEvidenceDb,
  runRetainedFailureEvidence,
} from "./failure-evidence-retry-runner";
import type { FailureEvidenceSettlement } from "./failure-evidence-retry-types";
import { encodeIngestionFailureEvidence } from "./pipeline/failure-evidence";
import { PROCESS_DECISION_STATUS } from "./pipeline/outcomes";
import { RawSourceRecordError } from "./pipeline/raw-payload";

const record = courtListenerRecord();
const payload = JSON.stringify(record);
const observedAt = new Date("2026-03-19T13:22:00Z");
const source = {
  id: createSafeId<"caseLawSource">(),
  adapterKey: IMPORT_SOURCE_KEYS.COURTLISTENER,
  retainedEvidence: "enrolled",
  currentParserVersion: 1,
  dailyBudget: 10,
  mode: "enrolled",
  rowsBehind: 0,
} as const;
const claim = {
  claimId: sha256Hex("failure-evidence-retry-runner-claim"),
  sourceId: source.id,
  recordIdentity: "record:691922",
  payloadHash: sha256Hex(payload),
  errorType: "InternalWrite",
  observationOrder: 41n,
  targetRuleVersion: null,
  retryRuleVersion: null,
  attempt: 2,
  readmissions: 0,
  retryClass: EVIDENCE_RETRY_CLASS.INTERNAL,
};
const capture = {
  payload,
  sourceDocumentId: record.cluster.id,
  observedAt,
  refusedTextRule: null,
};
const processed = Result.ok({
  status: PROCESS_DECISION_STATUS.COMPLETE,
  inserted: true,
  searchVectorFailed: false,
} as const);

type RunnerDependencies = Parameters<typeof runRetainedFailureEvidence>[1];
const dependencies = () =>
  ({
    read: async () => capture,
    apply: async () => panic("Writer must never run for this claim"),
    settle: async () => panic("Settlement must never run for this claim"),
    fence: async () => {},
    log: () => panic("Unexpected retained failure report"),
  }) satisfies RunnerDependencies;

test("retained evidence reaches canonical apply once under the original observation", async () => {
  await withTestFetchInterceptor(
    () => panic("Replay must not contact the publisher"),
    async () => {
      let reads = 0;
      let writes = 0;
      const result = await runRetainedFailureEvidence(
        { source, claim },
        {
          ...dependencies(),
          read: async (reserved) => {
            reads += 1;
            expect(reserved).toBe(claim);
            return capture;
          },
          apply: async ({ input, observedAt: timestamp, claim: reserved }) => {
            writes += 1;
            expect(reserved).toBe(claim);
            expect(timestamp).toBe(observedAt);
            expect(input.sourceDocumentId).toBe(record.cluster.id);
            return processed;
          },
          settle: async (reserved, settlement) => {
            expect(writes).toBe(1);
            expect(reserved).toBe(claim);
            expect(settlement).toEqual({ type: "applied" });
            // Canonical work was complete, but a newer observation won the CAS.
            return "superseded";
          },
        },
      );
      expect(result).toEqual({ outcome: "superseded" });
      expect(reads).toBe(1);
      expect(writes).toBe(1);
    },
  );
});

test("a permanent raw refusal spends the claim without stopping other replay work", async () => {
  const logged: unknown[] = [];
  const result = await runRetainedFailureEvidence(
    { source, claim },
    {
      ...dependencies(),
      apply: async () =>
        Result.err(
          new RawSourceRecordError({
            message: "Stored file cannot be copied",
            cause: undefined,
            provisionalDecisionId: undefined,
          }),
        ),
      settle: async (_reserved, settlement) => {
        expect(settlement).toEqual({ type: "retry" });
        return "retryable";
      },
      log: (line) => {
        logged.push(line);
      },
    },
  );
  expect(result).toEqual({ outcome: "retryable" });
  expect(logged).toEqual([
    {
      event: "case_law.replay.failure_evidence_failed",
      sourceId: source.id,
      claimId: claim.claimId,
      "error.type": "RawSourceRecordError",
    },
  ]);
});

test("an absent exact claim leaves the newer observation alone", async () => {
  expect(
    await runRetainedFailureEvidence(
      { source, claim },
      {
        ...dependencies(),
        read: async () => undefined,
      },
    ),
  ).toEqual({ outcome: "superseded" });
});

test("a claim for another rule version cannot parse or write", async () => {
  const activeVersion = sharedTextRuleVersion(
    RTF_RESIDUE_RULE_ID,
    SHARED_TEXT_RULE_CURRENT_VERSIONS,
  );
  expect(
    await runRetainedFailureEvidence(
      {
        source,
        claim: { ...claim, targetRuleVersion: activeVersion + 1 },
      },
      {
        ...dependencies(),
        read: async () => ({
          ...capture,
          refusedTextRule: RTF_RESIDUE_RULE_ID,
        }),
      },
    ),
  ).toEqual({ outcome: "superseded" });
});

test("a source with an unfenced attachment path is held before the capture is read", async () => {
  expect(
    await runRetainedFailureEvidence(
      {
        source: { ...source, adapterKey: ADAPTER_KEYS.CZ_NS_SBIRKA },
        claim,
      },
      {
        ...dependencies(),
        read: async () => panic("Unsupported source must not read its capture"),
        settle: async (_reserved, settlement) => {
          expect(settlement).toEqual({
            type: "held",
            reason: EVIDENCE_RETRY_HOLD_REASON.UNSUPPORTED_SOURCE,
          });
          return "blocked";
        },
      },
    ),
  ).toEqual({ outcome: "blocked" });
});

test("a bounded claim with no retained raw is held without handing data to the writer", async () => {
  const missing = encodeIngestionFailureEvidence({
    type: "decision",
    decision: {
      caseNumber: "26-91628",
      court: "Supreme Court of the United States",
      language: "en",
      sourceDocumentId: record.cluster.id,
      metadata: {},
      fulltext: "Rendered passage from a refused document.",
    },
  });
  const cases = [
    { payload: null, reason: EVIDENCE_RETRY_HOLD_REASON.INVALID_EVIDENCE },
    {
      payload: missing.payload,
      reason: EVIDENCE_RETRY_HOLD_REASON.MISSING_INPUT,
    },
  ];
  for (const { payload: retained, reason } of cases) {
    const result = await runRetainedFailureEvidence(
      {
        source,
        claim: { ...claim, payloadHash: missing.payloadHash },
      },
      {
        ...dependencies(),
        read: async () => ({ ...capture, payload: retained }),
        settle: async (_reserved, settlement) => {
          expect(settlement).toEqual({ type: "held", reason });
          return "blocked";
        },
      },
    );
    expect(result).toEqual({ outcome: "blocked" });
  }
});

class InternalWriterFailure extends TaggedError("InternalWriterFailure")<{
  message: string;
}> {}

test.each([
  "during raw upload",
  "during graph lock",
  "during source lock",
  "during canonical write",
] as const)("slot loss %s prevents commit", async (when) => {
  const lostSlot = new InternalWriterFailure({
    message: "Heavy slot replaced",
  });
  const committed: string[] = [];
  const locks: string[] = [];
  const transact: ScopedDb<{
    changes: string[];
    execute: (query: SQL) => Promise<unknown>;
  }> = async (work) => {
    const changes: string[] = [];
    const result = await work({
      changes,
      execute: async (query) => {
        expect(new PgDialect().sqlToQuery(query).sql).toContain(
          "pg_advisory_xact_lock",
        );
        locks.push("graph");
        active = when !== "during graph lock";
        return [];
      },
    });
    committed.push(...changes);
    return result;
  };
  let active = when !== "during raw upload";
  const fencedDb = guardRetainedFailureEvidenceDb(transact, {
    assertSlot: async () => {
      if (!active) {
        throw lostSlot;
      }
    },
    lockSourceLease: async ({ changes }) => {
      expect(locks).toEqual(["graph"]);
      locks.push("source");
      expect(changes).toEqual([]);
      active = when !== "during source lock";
    },
  });
  const attempt = fencedDb(async ({ changes }) => {
    expect(active).toBe(true);
    changes.push("canonical row and exact evidence claim");
    active = false;
  });
  expect(await rejectionOf(attempt)).toBe(lostSlot);
  expect(committed).toEqual([]);
});

test("retained writes admit the graph before the source and reuse the same transaction", async () => {
  const order: string[] = [];
  const tx = {
    execute: async (query: SQL) => {
      expect(new PgDialect().sqlToQuery(query).sql).toContain(
        "pg_advisory_xact_lock",
      );
      order.push("graph");
      return [];
    },
  };
  const transact: ScopedDb<typeof tx> = async (work) => {
    const result = await work(tx);
    order.push("commit");
    return result;
  };
  const guarded = guardRetainedFailureEvidenceDb(transact, {
    assertSlot: async () => await Promise.resolve(),
    lockSourceLease: async (locked) => {
      expect(locked).toBe(tx);
      order.push("source");
    },
  });
  await runCitationGraphTransaction(guarded, async (admitted) => {
    expect(Object.is(admitted, tx)).toBe(true);
    order.push("write");
  });
  // The replay holds the graph exclusive, so the inner admission takes no
  // second lock.
  expect(order).toEqual(["graph", "source", "write", "commit"]);
});

test("retained corpus pack writes lock pack addresses, then the source, without the graph", async () => {
  const statements: string[] = [];
  const stubTx = () => ({
    execute: async (query: SQL) => {
      statements.push(new PgDialect().sqlToQuery(query).sql);
      return await Promise.resolve([]);
    },
  });
  const transact: ScopedDb = async (work) =>
    await work(transactionDouble(stubTx()));
  const guard = {
    assertSlot: async () => await Promise.resolve(),
    lockSourceLease: async () => {
      statements.push("source");
      await Promise.resolve();
    },
  };
  const lockAddress = async (tx: Transaction) => {
    await lockCaseLawKeys({
      tx,
      namespace: "corpusAddress",
      keys: ["case-law/packs/retained"],
    });
  };

  await runTransactionAfter(
    guardRetainedFailureEvidenceCorpusDb(transact, guard),
    lockAddress,
    async () => {
      statements.push("write");
      await Promise.resolve();
    },
  );
  expect(statements.at(0)).toContain("hashtextextended");
  expect(statements.slice(1)).toEqual(["source", "write"]);

  // Admitted to the graph first, the same lock breaks the declared order.
  expect(
    String(
      await rejectionOf(
        guardRetainedFailureEvidenceDb(transact, guard)(lockAddress),
      ),
    ),
  ).toContain("Take the corpusAddress lock before the citationGraph lock");
});

test("losing the source fence after parsing leaves the claim for recovery", async () => {
  const failure = new InternalWriterFailure({
    message: "Source lease expired",
  });
  let fenceChecks = 0;
  const cancellation = runRetainedFailureEvidence(
    { source, claim },
    {
      ...dependencies(),
      fence: async () => {
        fenceChecks += 1;
        if (fenceChecks === 2) {
          throw failure;
        }
      },
    },
  );
  expect(await rejectionOf(cancellation)).toBe(failure);
});

test("internal writer errors use the charged attempt and the existing retry settlement", async () => {
  const settlements: FailureEvidenceSettlement[] = [];
  const logs: unknown[] = [];
  const result = await runRetainedFailureEvidence(
    { source, claim },
    {
      ...dependencies(),
      apply: async () =>
        Result.err(
          new InternalWriterFailure({
            message: "Internal writer failure from a retained source document.",
          }),
        ),
      settle: async (reserved, settlement) => {
        expect(reserved).toBe(claim);
        settlements.push(settlement);
        return "retry-exhausted";
      },
      log: (event) => {
        logs.push(event);
      },
    },
  );
  expect(result).toEqual({
    outcome: "retry-exhausted",
    failure: {
      code: "unexpected",
      scope: "systemic",
      messageClass: "unexpected",
    },
  });
  expect(settlements).toEqual([{ type: "retry" }]);
  expect(logs).toEqual([
    {
      event: "case_law.replay.failure_evidence_failed",
      sourceId: claim.sourceId,
      claimId: claim.claimId,
      code: "unexpected",
      scope: "systemic",
      messageClass: "unexpected",
    },
  ]);
});
