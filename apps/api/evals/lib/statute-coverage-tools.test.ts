import { describe, expect, test } from "bun:test";

import { createTestState } from "@stll/test-state";

import { env } from "@/api/env";

import {
  callReadStatute,
  matchedProvisionsIn,
  payloadOf,
} from "./statute-coverage-tools";

const state = createTestState({ file: import.meta.path, config: env });

/** The title (`HLAVA …`) each matched provision sits in, by anchor. */
const titlesByAnchor = async (query: string) => {
  state.setConfig("FEATURE_PUBLIC_LAW", true);
  const result = await callReadStatute({
    eli: "https://www.e-sbirka.cz/eli/cz/sb/2012/90",
    query,
  });
  expect(result.isError).not.toBe(true);
  return Object.fromEntries(
    matchedProvisionsIn(payloadOf(result)).map(({ anchor, headingPath }) => [
      anchor,
      headingPath.at(1),
    ]),
  );
};

// The counterparts the eval's scenarios require must be reachable through
// the tool itself; a model is scored only on whether it asks.
describe("read_statute query over the coverage fixture", () => {
  test("financial assistance: the general rule and each company form's own", async () => {
    expect(await titlesByAnchor("finanční asistenci")).toEqual({
      par_41: "HLAVA I\nZÁKLADNÍ USTANOVENÍ",
      par_190: "HLAVA IV\nSPOLEČNOST S RUČENÍM OMEZENÝM",
      par_200: "HLAVA IV\nSPOLEČNOST S RUČENÍM OMEZENÝM",
      par_311: "HLAVA V\nAKCIOVÁ SPOLEČNOST",
    });
  });

  test("the general meeting's powers: one provision per company form", async () => {
    expect(await titlesByAnchor("působnosti valné hromady")).toEqual({
      par_190: "HLAVA IV\nSPOLEČNOST S RUČENÍM OMEZENÝM",
      par_421: "HLAVA V\nAKCIOVÁ SPOLEČNOST",
    });
  });
});
