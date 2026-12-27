// Recorded by scripts/record-eu-provision-reference.ts from main at
// 44ad33d84a1cc851ce1307826e5bafe657cae105 using the three locating suites.
// The parser source is pinned; imported dependencies come from the recording
// checkout and are not independently pinned. These are finite reference inputs.
import { panic } from "better-result";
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
    dates: v.pipe(v.array(v.string()), v.minLength(1)),
    records: v.pipe(
      v.array(v.tuple([count, v.string(), count, count, count, sha256])),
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

// Text starts with `prefixLength` UTF-16 code units from the previous row.
let previousText = "";
const records = fixture.records.map(
  ([
    prefixLength,
    suffix,
    dateIndex,
    locatedCount,
    inspectedCount,
    expected,
  ]) => {
    const citedOn = fixture.dates.at(dateIndex);
    if (prefixLength > previousText.length || citedOn === undefined) {
      panic("Invalid prefix length or date index in the recorded EU citations");
    }
    const text = previousText.slice(0, prefixLength) + suffix;
    previousText = text;
    return { text, citedOn, locatedCount, inspectedCount, expected };
  },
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
    "Čl. 1 Úmluvy o ochraně lidských práv a základních svobod (č. 209/1992 Sb.) (Prot. č. 1)",
    "Čl. 1 Úmluvy o ochraně lidských práv a základních svobod (č. 209/1992 Sb.) (Dodatkový protokol č. 1)",
  ];
  const recorded = new Set(records.map(({ text }) => text));
  expect(required.filter((text) => !recorded.has(text))).toEqual([]);
});

const digest = (
  located: readonly unknown[],
  inspected: readonly unknown[],
): string => sha256Hex(JSON.stringify([located, inspected]));

/** The recording in parts, so each test stays far below its time limit. */
const PART_SIZE = 1000;
const parts = Array.from(
  { length: Math.ceil(records.length / PART_SIZE) },
  (_, part) => ({
    first: part * PART_SIZE,
    part: records.slice(part * PART_SIZE, (part + 1) * PART_SIZE),
  }),
);

test("the parts hold the whole recording", () => {
  expect(parts.flatMap(({ part }) => part)).toEqual(records);
});

test.each(parts)(
  "the legacy reader preserves the recorded main output from record $first",
  ({ part }) => {
    const differing = part.filter(
      ({ text, citedOn, expected }) =>
        digest(
          locateEuProvisionCitations(text, { citedOn }),
          inspectEuProvisionCitations(text, { citedOn }),
        ) !== expected,
    );
    expect(differing).toEqual([]);
  },
);

test.each(parts)(
  "the additive reader preserves the recorded main output from record $first",
  ({ part }) => {
    const differing = part.filter(
      ({ text, citedOn, locatedCount, inspectedCount, expected }) =>
        digest(
          locateInstrumentProvisionCitations(text, { citedOn }).slice(
            0,
            locatedCount,
          ),
          inspectInstrumentProvisionCitations(text, { citedOn }).slice(
            0,
            inspectedCount,
          ),
        ) !== expected,
    );
    expect(differing).toEqual([]);
  },
);
