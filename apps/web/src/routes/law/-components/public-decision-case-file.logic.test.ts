import { describe, expect, test } from "bun:test";

import { toSafeId } from "@/lib/safe-id";
import {
  caseFileNextPageHref,
  hasOtherCaseFileDocuments,
  isCurrentCaseFileDocument,
} from "@/routes/law/-components/public-decision-case-file.logic";

const decisionId = (id: string) => toSafeId<"caseLawDecision">(id);

const DECISION = {
  id: decisionId("judgment-en"),
  languageAlternates: [
    { id: decisionId("judgment-en") },
    { id: decisionId("judgment-cs") },
  ],
  languageGroupKey: "C-673/17",
};

describe("whether the case file is worth showing", () => {
  const judgment = { id: decisionId("judgment-en"), languageGroupKey: null };
  const translation = {
    id: decisionId("judgment-cs"),
    languageGroupKey: "C-673/17",
  };
  const opinion = {
    id: decisionId("opinion-en"),
    languageGroupKey: "C-673/17-opinion",
  };

  test("only the open decision and its translations leave nothing to show", () => {
    expect(
      hasOtherCaseFileDocuments(
        { items: [judgment, translation], nextCursor: null },
        DECISION,
      ),
    ).toBe(false);
  });

  test("a namesake on the same docket remains a separate destination", () => {
    const namesake = {
      id: decisionId("other-en"),
      languageGroupKey: DECISION.languageGroupKey,
    };
    expect(isCurrentCaseFileDocument(namesake, DECISION)).toBe(false);
    expect(
      hasOtherCaseFileDocuments(
        { items: [namesake], nextCursor: null },
        DECISION,
      ),
    ).toBe(true);
  });

  test("another document in the case file is worth showing", () => {
    expect(
      hasOtherCaseFileDocuments(
        { items: [judgment, opinion], nextCursor: null },
        DECISION,
      ),
    ).toBe(true);
  });

  test("a further page is worth showing even when this page holds only the open decision", () => {
    expect(
      hasOtherCaseFileDocuments(
        { items: [judgment], nextCursor: "next" },
        DECISION,
      ),
    ).toBe(true);
  });
});

describe("case-file documents", () => {
  test("the open decision and its translations are current; other documents are not", () => {
    expect(
      isCurrentCaseFileDocument({ id: decisionId("judgment-en") }, DECISION),
    ).toBe(true);
    expect(
      isCurrentCaseFileDocument({ id: decisionId("judgment-cs") }, DECISION),
    ).toBe(true);
    expect(
      isCurrentCaseFileDocument({ id: decisionId("opinion-en") }, DECISION),
    ).toBe(false);
  });

  test("a document without a language group is current only by its own id", () => {
    expect(
      isCurrentCaseFileDocument(
        { id: decisionId("order-de") },
        { id: decisionId("judgment-de"), languageAlternates: [] },
      ),
    ).toBe(false);
  });

  test("the next page keeps the path, other parameters and the fragment", () => {
    expect(
      caseFileNextPageHref(
        {
          pathname: "/law/eu/cases/c-673-17",
          search: "?q=cookies&caseFileCursor=old",
          hash: "p-12",
        },
        "next+cursor/2",
      ),
    ).toBe(
      "/law/eu/cases/c-673-17?q=cookies&caseFileCursor=next%2Bcursor%2F2#p-12",
    );
    expect(
      caseFileNextPageHref(
        { pathname: "/law/eu/cases/c-673-17", search: "", hash: "" },
        "c2",
      ),
    ).toBe("/law/eu/cases/c-673-17?caseFileCursor=c2");
  });
});
