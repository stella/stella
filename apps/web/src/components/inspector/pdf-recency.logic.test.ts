import { describe, expect, test } from "bun:test";

import {
  MAX_MOUNTED_PDFS,
  nextPdfRecency,
  samePdfRecency,
} from "@/components/inspector/pdf-recency.logic";

const open = (...ids: string[]) => new Set(ids);

describe("nextPdfRecency", () => {
  test("moves the active PDF to the front and keeps the rest in order", () => {
    expect(
      nextPdfRecency({
        previous: ["a", "b", "c"],
        openPdfIds: open("a", "b", "c"),
        activePdfId: "c",
      }),
    ).toEqual(["c", "a", "b"]);
  });

  test("caps the list at the mounted limit, dropping the least recent", () => {
    const next = nextPdfRecency({
      previous: ["a", "b", "c"],
      openPdfIds: open("a", "b", "c", "d"),
      activePdfId: "d",
    });
    expect(next).toEqual(["d", "a", "b"]);
    expect(next).toHaveLength(MAX_MOUNTED_PDFS);
  });

  test("drops closed tabs", () => {
    expect(
      nextPdfRecency({
        previous: ["a", "b", "c"],
        openPdfIds: open("a", "c"),
        activePdfId: "a",
      }),
    ).toEqual(["a", "c"]);
  });

  test("keeps the order without an active PDF, apart from closed tabs", () => {
    expect(
      nextPdfRecency({
        previous: ["b", "a", "c"],
        openPdfIds: open("a", "b"),
        activePdfId: null,
      }),
    ).toEqual(["b", "a"]);
  });

  test("settles: applying the same input again changes nothing", () => {
    const input = { openPdfIds: open("a", "b", "c", "d"), activePdfId: "b" };
    const once = nextPdfRecency({ previous: ["d", "c", "a"], ...input });
    const twice = nextPdfRecency({ previous: once, ...input });
    expect(samePdfRecency(once, twice)).toBe(true);
  });
});

describe("samePdfRecency", () => {
  test("compares ids and their order", () => {
    expect(samePdfRecency(["a", "b"], ["a", "b"])).toBe(true);
    expect(samePdfRecency(["a", "b"], ["b", "a"])).toBe(false);
    expect(samePdfRecency(["a"], ["a", "b"])).toBe(false);
  });
});
