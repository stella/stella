/**
 * Every registered source that re-parses a stored payload reads it beside the
 * metadata the writer stored: the publisher's texts, why each is absent and
 * the URL diagnostics are keys of that metadata, never the publisher's own.
 *
 * The sources come from the registry, so a new one is covered by itself.
 */
import { panic, Result } from "better-result";
import { describe, expect, spyOn, test } from "bun:test";

import { DECISION_TEXT_FIELD_KEYS } from "@stll/api-contract/case-law-text-field";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/case-law-consts";
import {
  absentDecisionTextFields,
  type DecisionTextFields,
  presentTextField,
  TEXT_ABSENCE_REASON,
} from "@stll/case-law-ingestion-core/decision-text";
import {
  decodeSourceRawEnvelopeObjects,
  type IngestionResult,
  type StoredRawReparseInput,
  withSourceRawObjects,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { META_URL_DIAGNOSTICS } from "@stll/case-law-ingestion-core/metadata-urls";
import { sha256Hex } from "@stll/sha256/bun";

import {
  listSourceRegistrations,
  type SourceRegistrationKey,
} from "@/api/handlers/case-law/ingestion/adapters/adapter-registry";
import { metadataUrlSchemaForAdapter } from "@/api/handlers/case-law/ingestion/metadata-url-schemas";
import { reparseReadsBeyondRow } from "@/api/lib/case-law/replay-policy";
import { sanitizeResult } from "@/api/lib/legal-search/ingestion-normalization";
import { CASE_LAW_CONFORMANCE_FIXTURES } from "@/api/tests/helpers/case-law-enrolled-fixtures";
import { buildCaseLawFixture } from "@/api/tests/helpers/case-law-parity";
import { withTestFetch } from "@/api/tests/helpers/test-fetch";
import { asFetchMock } from "@/api/tests/helpers/test-tool-set";

const HELD_TEXTS = {
  abstract: presentTextField("Held abstract."),
  headnote: presentTextField("Held headnote."),
  legalSentence: presentTextField("Held legalSentence."),
  summary: presentTextField("Held summary."),
} as const satisfies DecisionTextFields;

const URL_DIAGNOSTICS = {
  entries: [{ address: "attachmentUrl", reason: "unsupported-url-value" }],
  overflowCount: 0,
};

/** The metadata column as the writer stores this decision's. */
const storedMetadata = (
  key: SourceRegistrationKey,
  decision: IngestionResult,
  textFields: DecisionTextFields,
) => {
  const stored = sanitizeResult(
    { ...decision, textFields },
    metadataUrlSchemaForAdapter(key),
  ).unwrap("The fixture decision is one the writer stores");
  // A decision the text rules refuse is stored under metadata of its own.
  expect(stored.plainTextOutcome.type).toBe("accepted");
  return { ...stored.metadata, [META_URL_DIAGNOSTICS]: URL_DIAGNOSTICS };
};

const STORED_SHAPES = [
  {
    name: "every text held",
    metadataOf: (decision: IngestionResult, key: SourceRegistrationKey) =>
      storedMetadata(key, decision, HELD_TEXTS),
  },
  {
    name: "every text absent",
    metadataOf: (decision: IngestionResult, key: SourceRegistrationKey) =>
      storedMetadata(
        key,
        decision,
        absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
      ),
  },
  {
    // A row older than the absence keys holds the texts alone.
    name: "texts without absence keys",
    metadataOf: (decision: IngestionResult) => ({
      ...decision.metadata,
      ...Object.fromEntries(
        DECISION_TEXT_FIELD_KEYS.map((key) => [key, `Held ${key}.`]),
      ),
    }),
  },
  {
    // An older parser could store a text that reads as nothing.
    name: "texts of markup alone",
    metadataOf: (decision: IngestionResult) => ({
      ...decision.metadata,
      ...Object.fromEntries(
        DECISION_TEXT_FIELD_KEYS.map((key) => [key, "<br />&nbsp;"]),
      ),
    }),
  },
] as const;

const storedInput = (
  decision: IngestionResult,
  metadata: Record<string, unknown>,
): StoredRawReparseInput => {
  const payload =
    decision.sourceRaw ?? panic("The fixture stores no raw payload");
  const captured = Object.entries(decision.sourceRawObjects ?? {});
  // The pipeline names each captured object when it stores the payload; a
  // fixture that already names them keeps its own names.
  const named = decodeSourceRawEnvelopeObjects(payload);
  const refs = Object.fromEntries(
    captured.map(([part, { bytes, contentType }]) => [
      part,
      named[part] ?? {
        location: `fixture/${part}`,
        sha256: sha256Hex(bytes),
        contentType,
        byteLength: bytes.byteLength,
      },
    ]),
  );
  const sourceRaw =
    captured.length === 0 ? payload : withSourceRawObjects(payload, refs);
  const objects = new Map(
    captured.map(([part, { bytes }]) => [refs[part]?.location, bytes]),
  );
  return {
    readObject: async (key) =>
      await Promise.resolve(Result.ok(objects.get(key) ?? null)),
    raw: new TextEncoder().encode(sourceRaw),
    contentType: decision.sourceRawContentType ?? null,
    caseNumber: decision.caseNumber,
    sourceDocumentId: decision.sourceDocumentId ?? null,
    language: decision.language,
    court: decision.court,
    ecli: decision.ecli ?? null,
    decisionDate: decision.decisionDate ?? null,
    decisionType: decision.decisionType ?? null,
    sourceUrl: decision.sourceUrl ?? null,
    documentUrl: decision.documentUrl ?? null,
    metadata,
  };
};

/**
 * Sources whose conformance fixture cannot be re-parsed from its own stored
 * payload, each with the reason. One whose fixture re-parses must leave.
 */
const WITHOUT_REPLAY_FIXTURE = [
  {
    key: ADAPTER_KEYS.SK_COURTS,
    reason:
      "its fixture captures no decision PDF, which the re-parse requires; the metadata is still read before that refusal",
  },
] as const satisfies readonly { key: SourceRegistrationKey; reason: string }[];

const REPLAYED_SOURCES = listSourceRegistrations().flatMap(
  ({ key, source }) => {
    const { reparseStoredRaw } = source;
    return reparseStoredRaw === undefined ? [] : [{ key, reparseStoredRaw }];
  },
);

describe("a stored row's own metadata never fails its re-parse", () => {
  for (const { key, reparseStoredRaw } of REPLAYED_SOURCES) {
    test(`${key}: re-parses every shape the writer stores`, async () => {
      const decision = await buildCaseLawFixture(
        CASE_LAW_CONFORMANCE_FIXTURES[key](),
      );
      const clean = await reparseStoredRaw(
        storedInput(decision, decision.metadata),
      );
      expect(clean.type === "parsed").toBe(
        !WITHOUT_REPLAY_FIXTURE.some((source) => source.key === key),
      );
      for (const { name, metadataOf } of STORED_SHAPES) {
        const outcome = await reparseStoredRaw(
          storedInput(decision, metadataOf(decision, key)),
        );
        expect(outcome.type, name).toBe(clean.type);
        if (outcome.type !== "parsed") {
          continue;
        }
        expect(outcome.result.plainTextOutcome.type, name).toBe("accepted");
        // The writer refuses a text key among the publisher's metadata.
        expect(
          sanitizeResult(
            outcome.result,
            metadataUrlSchemaForAdapter(key),
          ).isOk(),
          name,
        ).toBe(true);
      }
    });
  }
});

/**
 * Runs a re-parse and names what it read beyond its input: the clock, the
 * network, or both.
 */
const readsBeyondInput = async (
  run: () => Promise<unknown>,
): Promise<string[]> => {
  const reads = new Set<string>();
  const now = Temporal.Now;
  const real = {
    instant: now.instant.bind(now),
    plainDateISO: now.plainDateISO.bind(now),
    plainDateTimeISO: now.plainDateTimeISO.bind(now),
    zonedDateTimeISO: now.zonedDateTimeISO.bind(now),
  };
  const realDate = globalThis.Date;
  const spies = [
    spyOn(now, "instant").mockImplementation(() => {
      reads.add("clock");
      return real.instant();
    }),
    spyOn(now, "plainDateISO").mockImplementation((zone) => {
      reads.add("clock");
      return real.plainDateISO(zone);
    }),
    spyOn(now, "plainDateTimeISO").mockImplementation((zone) => {
      reads.add("clock");
      return real.plainDateTimeISO(zone);
    }),
    spyOn(now, "zonedDateTimeISO").mockImplementation((zone) => {
      reads.add("clock");
      return real.zonedDateTimeISO(zone);
    }),
    spyOn(realDate, "now").mockImplementation(() => {
      reads.add("clock");
      return 0;
    }),
  ];
  globalThis.Date = new Proxy(realDate, {
    construct: (target, args: unknown[], newTarget) => {
      if (args.length === 0) {
        reads.add("clock");
      }
      const made: object = Reflect.construct(target, args, newTarget);
      return made;
    },
  });
  try {
    await withTestFetch(
      asFetchMock(async () => {
        reads.add("network");
        return await Promise.reject(new TypeError("a re-parse never fetches"));
      }),
      run,
    );
  } finally {
    globalThis.Date = realDate;
    for (const spy of spies) {
      spy.mockRestore();
    }
  }
  return [...reads];
};

// A source in WITHOUT_REPLAY_FIXTURE is watched only up to its refusal.
describe("a re-parse reads the stored row and nothing else", () => {
  for (const { key, reparseStoredRaw } of REPLAYED_SOURCES) {
    const listed = reparseReadsBeyondRow(key);
    test(`${key}: ${listed ? "is listed for what it reads" : "reads no clock and no network"}`, async () => {
      const decision = await buildCaseLawFixture(
        CASE_LAW_CONFORMANCE_FIXTURES[key](),
      );
      const reads = await readsBeyondInput(
        async () =>
          await reparseStoredRaw(storedInput(decision, decision.metadata)),
      );
      expect(reads.length > 0).toBe(listed);
    });
  }
});
