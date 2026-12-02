// Recorded by scripts/record-eu-provision-reference.ts from main at
// 44ad33d84a1cc851ce1307826e5bafe657cae105 using the three locating suites.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import * as v from "valibot";

import { sha256Hex } from "@stll/sha256/node";

import {
  inspectEuProvisionCitations,
  inspectInstrumentProvisionCitations,
  locateEuProvisionCitations,
  locateInstrumentProvisionCitations,
} from "./eu-provision-citations";

const count = v.pipe(v.number(), v.safeInteger(), v.minValue(0));
const sha256 = v.pipe(v.string(), v.regex(/^[\da-f]{64}$/u));
const fixture = v.parse(
  v.object({
    sourceCommit: v.literal("44ad33d84a1cc851ce1307826e5bafe657cae105"),
    records: v.pipe(
      v.array(v.tuple([v.string(), v.string(), count, count, sha256])),
      // The matrix draws 64 citing forms per trial before deduplication.
      v.minLength(5000),
    ),
  }),
  JSON.parse(
    readFileSync(
      new URL("__fixtures__/eu-provision-reference.json", import.meta.url),
      "utf-8",
    ),
  ),
);

test("the recording includes the constructed instrument ownership regressions", () => {
  const english =
    "Article 1 of Protocol to the Convention for the Protection of Human Rights and Fundamental Freedoms (č. 209/1992 Sb.) concerning the abolition of the death penalty";
  const czech = "čl. 1 Úmluvy o ochraně lidských práv a základních svobod";
  const required = [
    `${english} (Protocol No. 6)`,
    `${english} in all circumstances (Protocol No. 13)`,
    `${english} (Protocol No. 117)`,
    `${czech}, publikované pod č. 209/1992 Sb., Protokolu č. 1 k této Úmluvě`,
    `${czech}, jakož i Protokolu č. 1 k této Úmluvě`,
    `${czech}, jakož i Smlouvy o fungování Evropské unie`,
    "Čl. 1 Úmluvy o ochraně lidských práv a základních svobod, publikované pod č. 209/1992 Sb., Protokolu č. 1",
    "Čl. 6 Úmluvy o ochraně lidských práv a základních svobod (č. 209/1992 Sb.) No. 117",
  ];
  const recorded = new Set(fixture.records.map(([text]) => text));
  expect(required.filter((text) => !recorded.has(text))).toEqual([]);
});

const digest = (
  located: readonly unknown[],
  inspected: readonly unknown[],
): string => sha256Hex(JSON.stringify([located, inspected]));

test("the legacy and additive readers preserve the recorded main output", () => {
  const differing: { reader: string; text: string; citedOn: string }[] = [];
  for (const [
    text,
    citedOn,
    locatedCount,
    inspectedCount,
    expected,
  ] of fixture.records) {
    const options = { citedOn };
    if (
      digest(
        locateEuProvisionCitations(text, options),
        inspectEuProvisionCitations(text, options),
      ) !== expected
    ) {
      differing.push({ reader: "legacy", text, citedOn });
    }
    if (
      digest(
        locateInstrumentProvisionCitations(text, options).slice(
          0,
          locatedCount,
        ),
        inspectInstrumentProvisionCitations(text, options).slice(
          0,
          inspectedCount,
        ),
      ) !== expected
    ) {
      differing.push({ reader: "additive", text, citedOn });
    }
  }
  expect(differing).toEqual([]);
});
