import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { PUBLIC_COUNTRIES } from "@stll/api-contract/public-country-capability";
import { assertProperty } from "@stll/property-testing";
import { createTestState } from "@stll/test-state";

import { envBase } from "@/api/env-base";
import {
  legislationCorpusDependencies,
  LegislationRevision,
} from "@/api/handlers/legislation/revision";
import { toSafeId } from "@/api/lib/branded-types";
import { CORPUS_STORAGE_MODES } from "@/api/lib/corpus-storage-mode";
import { EFFECTIVE_CONSOLIDATION } from "@/api/lib/legal-search/legislation-expression-classification";
import type { LegislationDocumentInput } from "@/api/lib/legal-search/legislation-ingestion-types";

const state = createTestState({ file: import.meta.path, config: envBase });

const input = {
  sourceId: toSafeId<"legislationSource">(
    "0198e331-e578-7000-8000-000000000f01",
  ),
  eli: "publisher:work:one",
  title: "A published act",
  country: "EU",
  language: "en",
  status: "unknown",
  version: {
    type: "consolidation",
    validFrom: "2020-01-01",
    end: { type: "open" },
  },
  expression: { publisherId: "publisher:expression:one" },
  rawHash: "raw-observation",
  metadata: {
    publisherEvidence: {
      inForce: { status: "not-stated", locator: "work/force" },
      dates: [
        {
          meaning: { type: "entry-into-force" },
          lexicalValue: "2020-01-01",
          normalizedDate: "2020-01-01",
          scope: { type: "work" },
          locator: "work/date/EV",
        },
        {
          meaning: { type: "applicability" },
          lexicalValue: "2021-01-01",
          normalizedDate: "2021-01-01",
          scope: { type: "provision", rawLocator: "AR 3" },
          locator: "work/date/MA",
          annotation: "Article 3",
        },
        {
          meaning: { type: "other", publisherCode: "source-sentinel" },
          lexicalValue: "9999-12-31",
          normalizedDate: null,
          scope: { type: "work" },
          locator: "work/end",
        },
      ],
    },
  },
} as const satisfies LegislationDocumentInput;

test("every jurisdiction enforces cutoff admission before revision writes", async () => {
  await assertProperty(
    "every jurisdiction enforces cutoff admission before revision writes",
    fc.property(fc.integer({ min: 1900, max: 2099 }), (year) => {
      const claimCutoff = `${year}-06-01`;
      for (const country of PUBLIC_COUNTRIES) {
        const revision = LegislationRevision.create({
          ...input,
          country: country.toLowerCase(),
          claimCutoff,
        });
        if (country === "AUT" || country === "ITA") {
          expect(revision.unwrap().input.claimCutoff).toBe(claimCutoff);
        } else {
          expect(revision).toMatchObject({
            status: "error",
            error: { _tag: "LegislationCutoffRefused", country },
          });
        }
      }
    }),
  );
});

test("work aliases change the revision fingerprint, independent of alias ordering and duplicates", () => {
  const original = LegislationRevision.create(input).unwrap();
  const a = LegislationRevision.create({
    ...input,
    identifiers: ["alias:a", "alias:b"],
  }).unwrap();
  const b = LegislationRevision.create({
    ...input,
    identifiers: ["alias:b", "alias:a", "alias:a"],
  }).unwrap();
  expect(a.sourceHash(EFFECTIVE_CONSOLIDATION)).not.toBe(
    original.sourceHash(EFFECTIVE_CONSOLIDATION),
  );
  expect(a.sourceHash(EFFECTIVE_CONSOLIDATION)).toBe(
    b.sourceHash(EFFECTIVE_CONSOLIDATION),
  );
});

test("a revision retains independent date meanings, provision scope and an unnormalized sentinel", () => {
  const revision = LegislationRevision.create(input).unwrap();
  const stored = revision.values(
    { sourceRawS3Key: null, sourceRawContentType: null },
    EFFECTIVE_CONSOLIDATION,
  );
  expect(stored.metadata.publisherEvidence).toEqual(
    input.metadata.publisherEvidence,
  );
  expect(stored.status).toBe("unknown");
  const changed = structuredClone(input);
  const corrected = LegislationRevision.create({
    ...changed,
    metadata: {
      publisherEvidence: {
        ...changed.metadata.publisherEvidence,
        inForce: { status: "stated", value: true, locator: "work/force" },
      },
    },
  }).unwrap();
  expect(corrected.sourceHash(EFFECTIVE_CONSOLIDATION)).not.toBe(
    revision.sourceHash(EFFECTIVE_CONSOLIDATION),
  );
  expect(revision.input.metadata?.publisherEvidence).toEqual(
    input.metadata.publisherEvidence,
  );
});

test("amendment channels affect revision identity while observation times do not", () => {
  const amendments = {
    observedAt: "2026-10-20T10:00:00Z",
    coverage: { type: "complete" },
    relations: [],
  } as const;
  const hash = (channel: string | undefined, observedAt: string) =>
    LegislationRevision.create({
      ...input,
      amendments: {
        ...amendments,
        relations: [],
        ...(channel === undefined ? {} : { channel }),
        observedAt,
      },
    })
      .unwrap()
      .sourceHash(EFFECTIVE_CONSOLIDATION);
  expect(hash("bulk", amendments.observedAt)).not.toBe(
    hash("sparql", amendments.observedAt),
  );
  expect(hash("bulk", amendments.observedAt)).toBe(
    hash("bulk", "2026-10-21T10:00:00Z"),
  );
  expect(hash(undefined, amendments.observedAt)).toBe(
    hash("legacy", amendments.observedAt),
  );
});

test.each(CORPUS_STORAGE_MODES)(
  "ingestion writes under the configured corpus mode: %s",
  (mode) => {
    state.setConfig("CORPUS_STORAGE_MODE", mode);
    expect(legislationCorpusDependencies().mode).toBe(mode);
  },
);

test("an operation keeps the corpus mode it started with", () => {
  state.setConfig("CORPUS_STORAGE_MODE", "dual-write");
  const started = legislationCorpusDependencies();
  state.setConfig("CORPUS_STORAGE_MODE", "off");
  expect(started.mode).toBe("dual-write");
});
