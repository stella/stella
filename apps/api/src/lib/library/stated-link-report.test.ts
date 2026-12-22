/** Every act and book here is invented. */
import { Result } from "better-result";
import { expect, test } from "bun:test";

import { MARKDOWN_MIME_TYPE } from "@stll/api-contract/mime-types";
import { Temporal } from "@stll/time";

import { testScannedFile } from "@/api/tests/helpers/scanned-file";

import type { ActProvisionsReader } from "./cited-acts";
import { reportStatedLinks } from "./stated-link-report";

const HELD = "https://www.e-sbirka.cz/eli/cz/sb/2090/12";

const readActProvisions: ActProvisionsReader = async ({ eli }) =>
  await Promise.resolve(
    Result.ok(
      eli.endsWith("/2090/12")
        ? { type: "provisions", anchors: new Set(["par_1"]) }
        : { type: "not_held" },
    ),
  );

const reportOf = async (
  text: string,
  reader: ActProvisionsReader = readActProvisions,
) =>
  await reportStatedLinks({
    file: testScannedFile({
      bytes: new TextEncoder().encode(text).buffer,
      mimeType: MARKDOWN_MIME_TYPE,
    }),
    lawAsOf: "2091-01-01",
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
  const links = Array.from(
    { length: 250 },
    (_, index) => `[§ ${String(index + 2)}](${HELD}#par_${String(index + 2)})`,
  );
  const report = await reportOf(`# Kniha\n\n${links.join("\n")}\n`);
  expect(report).toMatchObject({
    type: "checked",
    notFound: 250,
    truncated: true,
  });
  expect(report.type === "checked" && report.unconfirmed.length).toBe(200);
});

test("a corpus that does not answer leaves the links unchecked", async () => {
  const report = await reportOf(
    `# Kniha\n\n[§ 1](${HELD}#par_1)\n`,
    async () => await Promise.resolve(Result.err("down")),
  );
  expect(report).toEqual({ type: "unavailable" });
});
