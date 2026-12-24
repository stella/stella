import { expect, test } from "bun:test";

import {
  LIBRARY_CITATION_STATUSES,
  LIBRARY_PARSE_STATUSES,
} from "@stll/api-contract/library";

import { libraryEditionReading } from "@/api/lib/library/revision-reading";

const UNDER_WAY = ["queued", "processing", null] as const;

test("an edition reads as moving on by itself only while a reading is under way", () => {
  for (const parseStatus of LIBRARY_PARSE_STATUSES) {
    for (const citationStatus of LIBRARY_CITATION_STATUSES) {
      for (const underWay of UNDER_WAY) {
        const { status } = libraryEditionReading({
          parseStatus,
          citationStatus,
          underWay,
        });
        expect(status === "queued" || status === "processing").toBe(
          parseStatus !== "ready" && underWay !== null,
        );
      }
    }
  }
});

test("a finished reading keeps its state, and one that ended silently has failed", () => {
  const stateOf = (parseStatus: (typeof LIBRARY_PARSE_STATUSES)[number]) =>
    libraryEditionReading({
      parseStatus,
      citationStatus: "processing",
      underWay: null,
    });
  expect(stateOf("ready")).toEqual({
    status: "ready",
    citationStatus: "processing",
  });
  expect(stateOf("incomplete")).toEqual({ status: "incomplete" });
  expect(stateOf("failed")).toEqual({ status: "failed" });
  expect(stateOf("queued")).toEqual({ status: "failed" });
  expect(stateOf("processing")).toEqual({ status: "failed" });
  expect(libraryEditionReading(undefined)).toEqual({ status: "failed" });
});
