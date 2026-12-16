import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { SEARCH_PAGE_END, SEARCH_PAGE_REACH } from "@stll/api-contract/search";

import type { Fetch } from "@/connection/http";

import {
  appendDecisionsPage,
  CASE_LAW_COUNTRIES,
  countryLabel,
  defaultCaseLawCountry,
  EMPTY_LIST_NOTICE,
  emptyListNotice,
  headnoteText,
  listDecisions,
} from "./case-law";
import type { DecisionSummary } from "./case-law";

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

test("a next page adds only decisions not already shown", () => {
  const decision = (id: string): DecisionSummary => ({
    id,
    caseNumber: id,
    court: "ÚS",
    decisionDate: null,
    decisionType: null,
    preview: null,
  });
  expect(
    appendDecisionsPage(
      [decision("a"), decision("b")],
      [decision("b"), decision("c")],
    ).map((d) => d.id),
  ).toEqual(["a", "b", "c"]);
});

test("every public jurisdiction has a flag label", () => {
  for (const country of CASE_LAW_COUNTRIES) {
    expect(countryLabel(country)).not.toBe(country);
  }
});

describe("what follows a searched page", () => {
  const answering =
    (answer: unknown): Fetch =>
    async () =>
      await Promise.resolve(Response.json(answer));
  const hit = {
    decisionId: "decision-1",
    caseNumber: "25 Cdo 1/2024",
    court: "Nejvyšší soud",
  };
  const page = async (answer: unknown) => {
    const read = await listDecisions({
      country: defaultCaseLawCountry("cs"),
      fetch: answering(answer),
      query: "smlouva",
      serverUrl: "https://stella.example.com",
    });
    return Result.isOk(read) ? read.value : panic("The search was refused");
  };
  const stopped = {
    nextCursor: null,
    paginationOutcome: { type: "truncated", reason: "scan_budget" },
    pageReach: SEARCH_PAGE_REACH.SCAN_BUDGET,
  };

  test("hits from a search that stopped say it stopped", async () => {
    expect((await page({ hits: [hit], ...stopped })).end).toBe(
      SEARCH_PAGE_END.STOPPED,
    );
  });

  test("no hits from a search that stopped are not no results", async () => {
    expect((await page({ hits: [], ...stopped })).end).toBe(
      SEARCH_PAGE_END.STOPPED,
    );
  });

  test("no hits from a search that read everything are no results", async () => {
    expect(
      (
        await page({
          hits: [],
          nextCursor: null,
          paginationOutcome: { type: "complete" },
          pageReach: SEARCH_PAGE_REACH.REACHED,
        })
      ).end,
    ).toBe(SEARCH_PAGE_END.COMPLETE);
  });

  test.each([
    { outcome: "a kind", paginationOutcome: { type: "paused" } },
    {
      outcome: "a reason",
      paginationOutcome: { type: "truncated", reason: "quota_budget" },
    },
  ])(
    "$outcome a newer server states reads as an incomplete answer",
    async ({ paginationOutcome }) => {
      expect(
        (
          await page({
            hits: [],
            nextCursor: null,
            paginationOutcome,
            pageReach: SEARCH_PAGE_REACH.REACHED,
          })
        ).end,
      ).toBe(SEARCH_PAGE_END.STOPPED);
    },
  );

  test("a reach a newer server states reads as an incomplete answer", async () => {
    expect(
      (
        await page({
          hits: [hit],
          nextCursor: null,
          paginationOutcome: { type: "complete" },
          pageReach: "index_budget",
        })
      ).end,
    ).toBe(SEARCH_PAGE_END.STOPPED);
  });

  test("an outcome without a kind is refused", async () => {
    const read = await listDecisions({
      country: defaultCaseLawCountry("cs"),
      fetch: answering({
        hits: [],
        nextCursor: null,
        paginationOutcome: { reason: "scan_budget" },
        pageReach: SEARCH_PAGE_REACH.REACHED,
      }),
      query: "smlouva",
      serverUrl: "https://stella.example.com",
    });
    expect(Result.isError(read)).toBe(true);
  });
});

test.each([
  [SEARCH_PAGE_END.MORE, EMPTY_LIST_NOTICE.NONE],
  [SEARCH_PAGE_END.STOPPED, EMPTY_LIST_NOTICE.STOPPED],
  [SEARCH_PAGE_END.COMPLETE, EMPTY_LIST_NOTICE.NO_RESULTS],
] as const)(
  "an empty list ending %s says %s, as web and the results app do",
  (end, notice) => {
    expect(emptyListNotice(end)).toBe(notice);
  },
);

test("every page end has an empty-list notice", () => {
  for (const end of Object.values(SEARCH_PAGE_END)) {
    expect(Object.values(EMPTY_LIST_NOTICE)).toContain(emptyListNotice(end));
  }
});
