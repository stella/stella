import { describe, expect, test } from "bun:test";

import { LIBRARY_PARSE_STATUSES } from "@stll/api-contract/library";
import type {
  LibraryEditionReading,
  LibraryParseStatus,
} from "@stll/api-contract/library";

import { libraryEditionReading } from "@/api/lib/library/revision-reading";

type Status = LibraryEditionReading["status"];

/** By the newest revision's stored state, then by the reading under way. */
const EXPECTED = {
  queued: { none: "failed", queued: "queued", processing: "processing" },
  processing: { none: "failed", queued: "queued", processing: "processing" },
  ready: { none: "ready", queued: "ready", processing: "ready" },
  incomplete: {
    none: "incomplete",
    queued: "queued",
    processing: "processing",
  },
  failed: { none: "failed", queued: "queued", processing: "processing" },
} as const satisfies Record<
  LibraryParseStatus,
  Record<"none" | "processing" | "queued", Status>
>;

describe("where the reading of an edition stands", () => {
  test.each(LIBRARY_PARSE_STATUSES)(
    "when its newest revision is stored as %s",
    (parseStatus) => {
      const statusWith = (underWay: "processing" | "queued" | null) =>
        libraryEditionReading({
          parseStatus,
          citationStatus: "pending",
          underWay,
        }).status;
      expect({
        none: statusWith(null),
        queued: statusWith("queued"),
        processing: statusWith("processing"),
      }).toEqual(EXPECTED[parseStatus]);
    },
  );

  test("a read edition says how far its citations are", () => {
    expect(
      libraryEditionReading({
        parseStatus: "ready",
        citationStatus: "processing",
        underWay: null,
      }),
    ).toEqual({ status: "ready", citationStatus: "processing" });
  });

  test("an edition without a revision has failed", () => {
    expect(libraryEditionReading(undefined)).toEqual({ status: "failed" });
  });
});
