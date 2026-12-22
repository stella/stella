import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { Temporal } from "@stll/time";

import { HttpStatusResponse } from "@/api/http/status";
import { runWithinRequestLatencyBudget } from "@/api/lib/load/request-latency-budget";
import { mapHandlerResult } from "@/api/mcp/capability-tools";

import type { CitedAct } from "./cited-acts";
import { readMarkdownBook } from "./markdown-book";
import type { CorpusNamedLaw } from "./stated-citations";
import {
  type LawReaders,
  readStatedLawBeforeSaving,
} from "./stated-law-before-saving";

const NOW = Temporal.Instant.from("2091-06-01T10:00:00Z");
const DAY = "2091-01-01";
const ACT = "https://www.e-sbirka.cz/eli/cz/sb/2090/12";
const ECLI = "ECLI:CZ:NS:2090:99.CDO.9999.2090.1";

const bookOf = (text: string) =>
  readMarkdownBook(new TextEncoder().encode(text), new Set()).unwrap();
const linked = bookOf(
  `# Kapitola\n\n[Zákon](${ACT}) a [rozsudek](ecli:${ECLI}).\n`,
);
const unlinked = bookOf("# Kapitola\n\nBez odkazů.\n");

const countingReaders = (answers: { acts: boolean }) => {
  const asked: { acts: CitedAct[]; laws: CorpusNamedLaw[] } = {
    acts: [],
    laws: [],
  };
  const readers: LawReaders = {
    readActProvisions: async (act) => {
      asked.acts.push(act);
      return await Promise.resolve(
        answers.acts
          ? Result.ok({ type: "not_held" as const })
          : Result.err("no answer"),
      );
    },
    readHeldLaws: async (laws) => {
      asked.laws.push(...laws);
      return await Promise.resolve(Result.ok(new Map()));
    },
  };
  return { asked, readers };
};

const read = async (books: (typeof linked)[], readers?: LawReaders) =>
  await readStatedLawBeforeSaving({
    books,
    editorialCutoffDate: DAY,
    now: NOW,
    ...(readers === undefined ? {} : { readers }),
  });

describe("reading the law a book links to before it is saved", () => {
  test("refuses the import when the corpus does not answer, and says what to do", async () => {
    const { readers } = countingReaders({ acts: false });
    const refused = await read([unlinked, linked], readers);
    if (Result.isOk(refused)) {
      return panic("The import went on without the law");
    }
    const { status, code, message, hint } = refused.error;
    expect({ status, code }).toEqual({
      status: 503,
      code: "upstream_unavailable",
    });
    // What the CLI and an agent see of it.
    const mapped = JSON.stringify(
      mapHandlerResult({
        id: "library.imports.uploads.commits.create",
        result: new HttpStatusResponse(status, { code, message, hint }),
      }),
    );
    expect(mapped).toContain("nothing was saved");
    expect(mapped).toContain("Import the book again in a few minutes");
  });

  test("refuses when the request has no time left to read the law and save", async () => {
    const refused = await runWithinRequestLatencyBudget(
      { label: "test", budgetMs: 1000 },
      async () => await read([linked]),
    );
    expect(Result.isError(refused)).toBe(true);
  });

  test("asks nothing for a book without links", async () => {
    const { asked, readers } = countingReaders({ acts: false });
    expect(Result.isOk(await read([unlinked], readers))).toBe(true);
    expect(asked).toEqual({ acts: [], laws: [] });
  });

  test("answers the import from what was read, asking the corpus once", async () => {
    const answers = { acts: true };
    const { asked, readers } = countingReaders(answers);
    const remembered = (await read([linked, linked], readers)).unwrap();
    const { acts, laws } = structuredClone(asked);
    expect(acts).toHaveLength(1);
    expect(laws).toContainEqual({ type: "decision", ecli: ECLI });
    // The corpus stops answering; what was read still does.
    answers.acts = false;
    for (const act of acts) {
      expect(Result.isOk(await remembered.readActProvisions(act))).toBe(true);
    }
    expect(Result.isOk(await remembered.readHeldLaws(laws))).toBe(true);
    expect(asked).toEqual({ acts, laws });
  });
});
