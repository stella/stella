/** Every act and book here is invented. */
import { Result } from "better-result";
import { expect, test } from "bun:test";

import {
  LIBRARY_LAW_ADDRESSES,
  LIBRARY_MARKDOWN_MAX_LISTED_LINKS,
} from "@stll/api-contract/library-markdown";
import { Temporal } from "@stll/time";

import type { ActProvisionsReader } from "./cited-acts";
import { IngestMarkdownError } from "./ingest-markdown";
import { readMarkdownBook } from "./markdown-book";
import { reportStatedLinks } from "./stated-link-report";

const HELD = "https://www.e-sbirka.cz/eli/cz/sb/2090/12";

const readActProvisions: ActProvisionsReader = async ({ eli, citedOn }) => {
  await Promise.resolve();
  if (!eli.endsWith("/2090/12")) {
    return Result.ok({ type: "not_held" });
  }
  return Result.ok(
    citedOn < "2090-01-01"
      ? { type: "no_text_on_date" }
      : {
          type: "provisions",
          anchors: new Set(["par_1"]),
          absenceOf: () => "absent",
        },
  );
};

type ReportOfOptions = {
  editorialCutoffDate?: string | null;
  reader?: ActProvisionsReader;
};

const reportOf = async (
  text: string,
  {
    editorialCutoffDate = "2091-01-01",
    reader = readActProvisions,
  }: ReportOfOptions = {},
) =>
  await reportStatedLinks({
    book: readMarkdownBook(new TextEncoder().encode(text), new Set()).mapError(
      ({ message }) => new IngestMarkdownError({ message }),
    ),
    editorialCutoffDate,
    now: Temporal.Instant.from("2092-01-01T12:00:00Z"),
    readActProvisions: reader,
    readHeldLaws: async () => await Promise.resolve(Result.ok(new Map())),
  });

test("the report counts the links and names those not found by line", async () => {
  const report = await reportOf(`# Kniha

[§ 1](${HELD}#par_1), [§ 9](${HELD}#par_9)

[nařízení](https://eur-lex.europa.eu/eli/reg/2090/1/oj) a [web](https://example.org)
`);
  expect(report).toEqual({
    type: "checked",
    stated: 3,
    found: 1,
    notChecked: 1,
    notFound: 1,
    unconfirmed: [
      {
        line: 3,
        text: "§ 9",
        address: `${HELD}#par_9`,
        reason: "provision_not_found",
      },
      expect.objectContaining({
        line: 5,
        text: "nařízení",
        reason: "not_checked",
      }),
    ],
    truncated: false,
  });
});

test("a long list is cut and says so, and the counts stay whole", async () => {
  const reportOfMissing = async (count: number) => {
    const links = Array.from(
      { length: count },
      (_, index) =>
        `[§ ${String(index + 2)}](${HELD}#par_${String(index + 2)})`,
    );
    const report = await reportOf(`# Kniha\n\n${links.join("\n")}\n`);
    return report.type === "checked"
      ? {
          notFound: report.notFound,
          listed: report.unconfirmed.length,
          truncated: report.truncated,
        }
      : report;
  };
  const limit = LIBRARY_MARKDOWN_MAX_LISTED_LINKS;
  expect(await reportOfMissing(limit)).toEqual({
    notFound: limit,
    listed: limit,
    truncated: false,
  });
  expect(await reportOfMissing(limit + 1)).toEqual({
    notFound: limit + 1,
    listed: limit,
    truncated: true,
  });
});

test("a file that holds only front matter cannot be imported", async () => {
  expect(await reportOf("---\ntitle: Kniha\n---\n")).toMatchObject({
    type: "unreadable",
  });
});

test("the addresses said to be looked up are, and those kept are not", async () => {
  for (const { address, provisions, check } of LIBRARY_LAW_ADDRESSES) {
    const links = [
      address,
      ...provisions.map(({ fragment }) => `${address}${fragment}`),
    ];
    const report = await reportOf(
      `# Kniha\n\n${links.map((link) => `[odkaz](${link})`).join(" ")}\n`,
    );
    expect(report).toMatchObject({
      type: "checked",
      stated: links.length,
      notChecked: check === "kept" ? links.length : 0,
    });
  }
});

test("a corpus that does not answer leaves the links unchecked", async () => {
  const report = await reportOf(`# Kniha\n\n[§ 1](${HELD}#par_1)\n`, {
    reader: async () => await Promise.resolve(Result.err("down")),
  });
  expect(report).toEqual({ type: "unavailable" });
});

test("the links are checked for the day of the import, not of the file", async () => {
  const book = `---\nlaw-as-of: 2091-01-01\n---\n\n[§ 1](${HELD}#par_1)\n`;
  expect(await reportOf(book)).toMatchObject({ found: 1 });
  expect(
    await reportOf(book, { editorialCutoffDate: "2080-01-01" }),
  ).toMatchObject({
    found: 0,
    unconfirmed: [{ reason: "no_text_on_date" }],
  });
});

test("an unreadable day leaves the links not checked", async () => {
  const book = `---\nlaw-as-of: léto\n---\n\n[§ 1](${HELD}#par_1)\n`;
  expect(await reportOf(book, { editorialCutoffDate: null })).toMatchObject({
    found: 0,
    notChecked: 1,
  });
});
