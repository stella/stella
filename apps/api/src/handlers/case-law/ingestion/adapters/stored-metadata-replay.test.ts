/**
 * Every registered source that re-parses a stored payload reads it beside the
 * metadata the writer stored: the publisher's texts, why each is absent and
 * the URL diagnostics are keys of that metadata, never the publisher's own.
 *
 * The sources come from the registry, so a new one is covered by itself.
 */
import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";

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
import { sanitizeResult } from "@/api/lib/legal-search/ingestion-normalization";
import {
  CASE_LAW_CONFORMANCE_FIXTURES,
  PL_UOKIK_RULING_PDF,
  plUokikFixture,
} from "@/api/tests/helpers/case-law-enrolled-fixtures";
import { buildCaseLawFixture } from "@/api/tests/helpers/case-law-parity";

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

const METADATA_FIXTURES = {
  ...CASE_LAW_CONFORMANCE_FIXTURES,
  // The file is read again for every shape, so one page stands in for sixteen;
  // `court-pdf-refusal.test.ts` re-parses the long one.
  [ADAPTER_KEYS.PL_UOKIK]: () => plUokikFixture({ file: PL_UOKIK_RULING_PDF }),
} as const satisfies typeof CASE_LAW_CONFORMANCE_FIXTURES;

describe("a stored row's own metadata never fails its re-parse", () => {
  for (const { key, reparseStoredRaw } of REPLAYED_SOURCES) {
    test(`${key}: re-parses every shape the writer stores`, async () => {
      const decision = await buildCaseLawFixture(METADATA_FIXTURES[key]());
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
