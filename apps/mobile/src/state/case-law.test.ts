import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { SEARCH_PAGE_END, SEARCH_PAGE_REACH } from "@stll/api-contract/search";

import type { Fetch } from "@/connection/http";
import { CATALOGS } from "@/i18n/catalogs";

import { ApiRequestError } from "./api-request";
import {
  appendDecisionsPage,
  CASE_LAW_COUNTRIES,
  caseLawRegion,
  defaultCaseLawCountry,
  headnoteText,
  listDecisions,
  readDecision,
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

describe("readDecision", () => {
  const sentencesFrom = async (stated: Record<string, unknown>) => {
    const result = await readDecision({
      decisionId: "decision",
      serverUrl: "https://example.test",
      fetch: async () =>
        await Promise.resolve(
          Response.json({
            id: "decision",
            caseNumber: "1 A 1/2026",
            caseNumberType: "case-number",
            court: "Court",
            country: "SVK",
            fulltext: "Text",
            ...stated,
          }),
        ),
    });
    return result.isOk()
      ? result.value.courtLegalSentences
      : panic("The decision must stay readable");
  };

  test("tells an unreadable court sentence record from a decision that has none", async () => {
    const record = {
      source: { name: "Court index", url: null },
      retrievedAt: "2026-12-22T10:00:00.000Z",
      allowsDerivedAi: true,
      sentences: [{ kind: "decision" as const, text: "A synthetic sentence." }],
      keywords: [],
    };
    expect(await sentencesFrom({})).toEqual({ type: "none" });
    expect(await sentencesFrom({ courtLegalSentences: [record] })).toEqual({
      type: "records",
      records: [record],
    });
    for (const courtLegalSentences of [
      [{ ...record, sentences: [{ kind: "later", text: "Text" }] }],
      [],
      null,
    ]) {
      expect(await sentencesFrom({ courtLegalSentences })).toEqual({
        type: "unreadable",
      });
    }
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

  const more = (
    decisions: DecisionSummary[],
    nextCursor: string,
  ): DecisionsPage => ({ decisions, nextCursor, end: SEARCH_PAGE_END.MORE });

  test("reads on past empty pages that continue, to the next decisions", async () => {
    const { asked, read } = reader({
      p2: more([], "p3"),
      p3: more([], "p4"),
      p4: more([decision("a")], "p5"),
    });
    const next = await readNextDecisions("p2", read);
    expect(next.unwrap()).toEqual(more([decision("a")], "p5"));
    expect(asked).toEqual(["p2", "p3", "p4"]);
  });

  test("ends at the last page, a stopped search or a failed read", async () => {
    for (const end of [SEARCH_PAGE_END.COMPLETE, SEARCH_PAGE_END.STOPPED]) {
      const page = { decisions: [], nextCursor: null, end };
      const last = reader({ p2: page });
      expect((await readNextDecisions("p2", last.read)).unwrap()).toEqual(page);
    }
    const failed = reader({ p2: more([], "gone") });
    expect(Result.isError(await readNextDecisions("p2", failed.read))).toBe(
      true,
    );
    expect(failed.asked).toEqual(["p2", "gone"]);
  });

  test("fails, never ends empty, on a cursor already read", async () => {
    for (const pages of [
      { p2: more([], "p2") },
      { p2: more([], "p3"), p3: more([], "p2") },
    ]) {
      const cycle = reader(pages);
      expect(Result.isError(await readNextDecisions("p2", cycle.read))).toBe(
        true,
      );
      expect(cycle.asked).toEqual(Object.keys(pages));
    }
  });
});

test("every public jurisdiction is called by its name in every language", () => {
  for (const { law } of Object.values(CATALOGS)) {
    const names: Readonly<Record<string, string>> = law.country;
    for (const country of CASE_LAW_COUNTRIES) {
      const region = caseLawRegion(country);
      expect(names[region]).toBeTruthy();
      expect(names[region]).not.toBe(region);
    }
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
