import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import {
  planDecisionBodyRestoration,
  restorationManifestSchema,
} from "@/api/scripts/decision-body-restoration-plan";
import {
  companionId,
  entry,
  holderId,
  observation,
  reader,
  rootId,
} from "@/api/tests/fixtures/decision-body-restoration";

describe("bounded body restoration plan", () => {
  test("canonical UUID casing precedes manifest uniqueness and publisher identity", () => {
    const mixed = {
      ...entry,
      decisionId: "ABCDEFAB-CDEF-4ABC-8DEF-ABCDEFABCDEF",
      publisher: {
        ...entry.publisher,
        sourceId: "FEDCBAFE-DCBA-4FED-8CBA-FEDCBAFEDCBA",
      },
    };
    const canonical = {
      ...mixed,
      decisionId: mixed.decisionId.toLowerCase(),
      publisher: {
        ...mixed.publisher,
        sourceId: mixed.publisher.sourceId.toLowerCase(),
      },
    };
    expect(v.parse(restorationManifestSchema, [mixed])).toEqual([canonical]);
    expect(
      v.safeParse(restorationManifestSchema, [mixed, canonical]).success,
    ).toBe(false);
    expect(
      v.safeParse(restorationManifestSchema, [
        { ...mixed, decisionId: "not-a-uuid" },
      ]).success,
    ).toBe(false);
  });
  test("rejects duplicate ids, unconfirmed classifications and extra apply inputs", () => {
    expect(v.safeParse(restorationManifestSchema, [entry, entry]).success).toBe(
      false,
    );
    expect(
      v.safeParse(restorationManifestSchema, [
        {
          ...entry,
          classification: { ...entry.classification, type: "no-header" },
        },
      ]).success,
    ).toBe(false);
    expect(
      v.safeParse(restorationManifestSchema, [{ ...entry, apply: true }])
        .success,
    ).toBe(false);
  });
  test("a classified candidate requires the frozen hash and publisher identity", () => {
    expect(
      v.safeParse(restorationManifestSchema, [
        { ...entry, expectedContentHash: null },
      ]).success,
    ).toBe(false);
    expect(
      v.safeParse(restorationManifestSchema, [{ ...entry, publisher: null }])
        .success,
    ).toBe(false);
  });
  test("a stale hash reads no body or companion", async () => {
    let extraReads = 0;
    const result = await planDecisionBodyRestoration(
      entry,
      reader({
        observe: async () => ({
          ...observation(rootId),
          contentHash: "c".repeat(64),
        }),
        companions: async () => {
          extraReads += 1;
          return [];
        },
        text: async () => {
          extraReads += 1;
          return "";
        },
      }),
    );
    expect(result.outcome).toBe("hash-changed");
    expect(extraReads).toBe(0);
  });
  test("same hash with a changed publisher identity is refused", async () => {
    const result = await planDecisionBodyRestoration(
      entry,
      reader({
        observe: async () => ({
          ...observation(rootId),
          identity: {
            ...entry.publisher,
            documentUrl: "https://example.org/new.pdf",
          },
        }),
      }),
    );
    expect(result.outcome).toBe("identity-changed");
  });
  test("classification evidence must match the current stored opening", async () => {
    const result = await planDecisionBodyRestoration(
      entry,
      reader({ text: async () => "Another opening" }),
    );
    expect(result.outcome).toBe("classification-evidence-changed");
  });
  test("a missing or ambiguous companion never produces a withdrawal proposal", async () => {
    for (const ids of [[], [companionId, holderId]]) {
      const result = await planDecisionBodyRestoration(
        entry,
        reader({ companions: async () => ids }),
      );
      expect(result.outcome).toBe("needs-companion-ingest");
      expect("pages" in result).toBe(false);
    }
  });
  test("more than32 holders refuse before any body evidence read", async () => {
    const holders = Array.from(
      { length: 33 },
      (_, index) =>
        `00000000-0000-7000-8000-${index.toString(16).padStart(12, "0")}`,
    );
    let bodyReads = 0;
    const observedIds: string[] = [];
    const result = await planDecisionBodyRestoration(
      entry,
      reader({
        observe: async (id) => {
          observedIds.push(id);
          return observation(id);
        },
        holders: async () => holders,
        text: async () => {
          bodyReads += 1;
          return "Opening ".repeat(100);
        },
      }),
    );
    expect(result.outcome).toBe("holder-limit-exceeded");
    expect(result).toMatchObject({
      holderLimit: 32,
      observedHolderCountAtLeast: 33,
    });
    expect(bodyReads).toBe(0);
    expect(observedIds).toEqual([rootId, companionId]);
    expect("pages" in result).toBe(false);
  });
  test("exactly32 holders remain eligible and final holder growth refuses", async () => {
    const holders = Array.from(
      { length: 32 },
      (_, index) =>
        `00000000-0000-7000-8000-${index.toString(16).padStart(12, "0")}`,
    );
    const atLimit = await planDecisionBodyRestoration(
      entry,
      reader({ holders: async () => holders }),
    );
    expect(atLimit.outcome).toBe("requires-companion-body-review");
    expect("pages" in atLimit).toBe(true);
    if ("pages" in atLimit) {
      expect(atLimit.pages).toHaveLength(33);
    }
    let holderReads = 0;
    const changed = await planDecisionBodyRestoration(
      entry,
      reader({
        holders: async () => {
          holderReads += 1;
          return holderReads === 1 ? holders : [...holders, holderId];
        },
      }),
    );
    expect(changed.outcome).toBe("holder-limit-exceeded");
    expect("pages" in changed).toBe(false);
  });
  test("deduplicates holders and records all affected pages with private evidence", async () => {
    const result = await planDecisionBodyRestoration(
      entry,
      reader({ holders: async () => [holderId, holderId] }),
    );
    expect(result.outcome).toBe("requires-companion-body-review");
    expect("pages" in result).toBe(true);
    if (!("pages" in result)) {
      return;
    }
    expect(result.readerVisiblePageCount).toBe(2);
    expect(result.pages).toHaveLength(2);
    expect(result.pages.at(0)?.evidence.first300Characters).toHaveLength(300);
    expect(result.cost.derivedRowDeletes).toBe(10);
    expect(result.cost.publisherRequestsFirstAttempt).toBe(1);
    expect(result.cost.sharedPackDeletes).toBe(0);
    expect(result.planSha256).toMatch(/^[a-f0-9]{64}$/u);
  });
  test("a row or holder-set change during evidence reads invalidates the plan", async () => {
    let changed = false;
    const result = await planDecisionBodyRestoration(
      entry,
      reader({
        observe: async (id) => ({
          ...observation(id),
          rowFingerprint: changed ? "new" : id,
        }),
        text: async () => {
          changed = true;
          return "Opening ".repeat(100);
        },
      }),
    );
    expect(result.outcome).toBe("snapshot-changed");
    let holderReads = 0;
    const holderResult = await planDecisionBodyRestoration(
      entry,
      reader({
        holders: async () => (++holderReads === 1 ? [holderId] : []),
      }),
    );
    expect(holderResult.outcome).toBe("holder-changed");
  });
  test("derived counts changing without a canonical revision invalidate the proposal", async () => {
    let captured = false;
    const result = await planDecisionBodyRestoration(
      entry,
      reader({
        observe: async (id) => ({
          ...observation(id),
          counts: { outgoingCitations: captured ? 9 : 2 },
        }),
        text: async () => {
          captured = true;
          return "Opening ".repeat(100);
        },
      }),
    );
    expect(result.outcome).toBe("snapshot-changed");
  });
  test("a second non-holder companion inserted during evidence collection invalidates the plan", async () => {
    const anotherCompanionId = "00000000-0000-4000-8000-000000000005";
    let captured = false;
    const result = await planDecisionBodyRestoration(
      entry,
      reader({
        companions: async () =>
          captured ? [companionId, anotherCompanionId] : [companionId],
        text: async () => {
          captured = true;
          return "Opening ".repeat(100);
        },
      }),
    );
    expect(result.outcome).toBe("companion-set-changed");
    expect("pages" in result).toBe(false);
  });
});
