import { expect, test } from "bun:test";

import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";

import { planDecisionMassime } from "@/api/handlers/case-law/ingestion/pipeline/decision-massime";

const sourceDocumentId = "1956:1:S";
const payload = {
  headerIndex: 0,
  massimaId: "3",
  testo: { status: "present", text: "Giudizio incidentale" },
};
const plan = (massime: unknown) =>
  planDecisionMassime({
    adapterKey: ADAPTER_KEYS.IT_CONSTITUTIONAL,
    sourceDocumentId,
    linkedMassime: massime,
    metadata: {
      italianArchive: {
        decision: { decisionId: sourceDocumentId },
        massimaHeaders: [
          { decisionId: sourceDocumentId },
          { decisionId: "1956:2:S" },
        ],
      },
    },
  });

test("only the Italian archive can replace a decision's complete set of massime", () => {
  expect(plan([payload])).toEqual([payload]);
  expect(plan([])).toEqual([]);
  expect(
    planDecisionMassime({
      adapterKey: ADAPTER_KEYS.AT_VFGH,
      sourceDocumentId,
      linkedMassime: [payload],
      metadata: {},
    }),
  ).toBeUndefined();
});

test.each([
  { massime: undefined },
  { massime: [payload, payload] },
  { massime: [{ ...payload, headerIndex: 1 }] },
  { massime: [{ ...payload, massimaId: "1956:1:S:3" }] },
])(
  "rejects a missing, repeated or mislinked headnote before writing",
  ({ massime }) => {
    expect(() => plan(massime)).toThrow(/massima identity|identified massime/u);
  },
);
