import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { ApiRequestError } from "./api-request";
import {
  appendDecisionsPage,
  CASE_LAW_COUNTRIES,
  countryLabel,
  defaultCaseLawCountry,
  headnoteText,
  readNextDecisions,
} from "./case-law";
import type { DecisionsPage, DecisionSummary } from "./case-law";

describe("defaultCaseLawCountry", () => {
  test("starts a reader in their language's jurisdiction", () => {
    expect<string>(defaultCaseLawCountry("cs")).toBe("CZE");
    expect<string>(defaultCaseLawCountry("sk")).toBe("SVK");
  });

  test("falls back to the first public jurisdiction", () => {
    expect<string>(defaultCaseLawCountry("de")).toBe(
      CASE_LAW_COUNTRIES[0] ?? "CZE",
    );
  });
});

describe("headnoteText", () => {
  test("reads a written headnote and a keyword filing", () => {
    expect(headnoteText({ type: "present", text: " Held. " })).toBe("Held.");
    expect(
      headnoteText({
        type: "keywords",
        items: ["Volby", "Ústava"],
        omitted: 0,
      }),
    ).toBe("Volby · Ústava");
  });

  test("shows nothing for an absent or unknown headnote", () => {
    expect(headnoteText({ type: "absent", reason: "not_published" })).toBe(
      null,
    );
    expect(headnoteText(undefined)).toBe(null);
  });
});

const decision = (id: string): DecisionSummary => ({
  id,
  caseNumber: id,
  court: "ÚS",
  decisionDate: null,
  decisionType: null,
  preview: null,
});

test("a next page adds only decisions not already shown", () => {
  expect(
    appendDecisionsPage(
      [decision("a"), decision("b")],
      [decision("b"), decision("c")],
    ).map((d) => d.id),
  ).toEqual(["a", "b", "c"]);
});

describe("readNextDecisions", () => {
  const reader = (pages: Record<string, DecisionsPage>) => {
    const asked: string[] = [];
    const read = async (cursor: string) => {
      asked.push(cursor);
      const page = pages[cursor];
      return page === undefined
        ? Result.err(
            new ApiRequestError({
              message: `no page ${cursor}`,
              status: 500,
            }),
          )
        : Result.ok(page);
    };
    return { asked, read };
  };

  test("reads on past empty pages that continue, to the next decisions", async () => {
    const { asked, read } = reader({
      p2: { decisions: [], nextCursor: "p3" },
      p3: { decisions: [], nextCursor: "p4" },
      p4: { decisions: [decision("a")], nextCursor: "p5" },
    });
    const next = await readNextDecisions("p2", read);
    expect(next.unwrap()).toEqual({
      decisions: [decision("a")],
      nextCursor: "p5",
    });
    expect(asked).toEqual(["p2", "p3", "p4"]);
  });

  test("ends at the last page or a failed read", async () => {
    const last = reader({ p2: { decisions: [], nextCursor: null } });
    expect((await readNextDecisions("p2", last.read)).unwrap()).toEqual({
      decisions: [],
      nextCursor: null,
    });
    const failed = reader({ p2: { decisions: [], nextCursor: "gone" } });
    expect(Result.isError(await readNextDecisions("p2", failed.read))).toBe(
      true,
    );
    expect(failed.asked).toEqual(["p2", "gone"]);
  });

  test("fails, never ends empty, on a cursor already read", async () => {
    for (const pages of [
      { p2: { decisions: [], nextCursor: "p2" } },
      {
        p2: { decisions: [], nextCursor: "p3" },
        p3: { decisions: [], nextCursor: "p2" },
      },
    ]) {
      const cycle = reader(pages);
      expect(Result.isError(await readNextDecisions("p2", cycle.read))).toBe(
        true,
      );
      expect(cycle.asked).toEqual(Object.keys(pages));
    }
  });
});

test("every public jurisdiction has a flag label", () => {
  for (const country of CASE_LAW_COUNTRIES) {
    expect(countryLabel(country)).not.toBe(country);
  }
});
