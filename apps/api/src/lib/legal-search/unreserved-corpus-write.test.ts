import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";

import { toSafeId } from "@/api/lib/branded-types";
import { prepareCorpusDocumentWrite } from "@/api/lib/legal-search/corpus-storage";
import type {
  WriteCorpusInput,
  WriteCorpusResult,
} from "@/api/lib/legal-search/corpus-storage";
import { writeUnreservedCorpusDocument } from "@/api/lib/legal-search/unreserved-corpus-write";

const INPUT: WriteCorpusInput = {
  documentId: toSafeId<"legislationDocument">(
    "0198e331-e578-7000-8000-000000000901",
  ),
  jurisdiction: "CZE",
  text: "Text",
  sections: null,
  ast: null,
  stored: null,
};

const planned = (): WriteCorpusResult => {
  const { plan } = prepareCorpusDocumentWrite(INPUT).unwrap(
    "The fixture document can be stored",
  );
  return plan.type === "put"
    ? plan.written
    : panic("The fixture document has something to store");
};

const writing = async (written: WriteCorpusResult) =>
  await writeUnreservedCorpusDocument({
    input: INPUT,
    askForUnheld: async (addresses) =>
      await Promise.resolve({ addresses, askedAtMs: 0 }),
    write: async () =>
      await Promise.resolve(Result.ok({ type: "written", written })),
  });

describe("a corpus write that reserves nothing", () => {
  test("is accepted when it stored exactly what it asked about", async () => {
    const written = planned();

    expect(
      (await writing(written)).unwrap("The write followed its plan"),
    ).toEqual({
      type: "uploaded",
      outcome: { type: "written", written },
      unheld: {
        addresses: [written.textKey, written.sectionsKey, written.astKey],
        askedAtMs: 0,
      },
    });
  });

  test.each(["textKey", "sectionsKey", "astKey"] as const)(
    "is refused when its %s is one nobody asked about",
    async (key) => {
      const written = planned();

      expect(
        await rejectionOf(
          writing({ ...written, [key]: `${written[key]}.elsewhere` }),
        ),
      ).toMatchObject({
        message: "A corpus write did not follow its own plan",
      });
    },
  );
});
