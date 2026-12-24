import { describe, expect, spyOn, test } from "bun:test";
import * as v from "valibot";

import { persistedDocumentAstSchema } from "@stll/legal-ast/document-ast";
import { rejectionOf } from "@stll/property-testing/rejection";
import { Temporal } from "@stll/time";

import { corpusAstCensus } from "@/api/lib/case-law/corpus-ast-census";
import { CorpusPayloadUnavailableError } from "@/api/lib/errors/tagged-errors";
import { formatCorpusLocation } from "@/api/lib/legal-search/corpus-location";
import {
  corpusMemberDigest,
  encodePack,
} from "@/api/lib/legal-search/corpus-pack";
import { CORPUS_TOMBSTONE_PRIME_MAX_AGE_MS } from "@/api/lib/legal-search/corpus-tombstone-answer";

const validAst = {
  version: 1,
  source: { system: "test", documentId: "synthetic", webUrl: "", printUrl: "" },
  metadata: {
    caseNumber: null,
    ecli: null,
    court: null,
    decisionDate: null,
    decisionType: null,
    keywords: [],
    statutes: [],
  },
  blocks: [
    {
      id: "b1",
      anchorId: "h-title",
      type: "heading",
      level: 1,
      inlines: [{ type: "text", text: "Synthetic decision" }],
      plainText: "Synthetic decision",
    },
  ],
};

const invalidAst = [validAst];

describe("stored reader-schema census", () => {
  test("a late question about a payload is asked before its read, and its refusal ends the census", async () => {
    const refused = new TypeError("the question was refused");
    const pack = await encodePack({
      jurisdiction: "CZE",
      members: [
        {
          kind: "raw",
          documentId: "synthetic",
          contentHash: corpusMemberDigest(new Uint8Array([1])),
          bytes: new Uint8Array([1]),
        },
      ],
    });
    const { location } = pack.entries.at(0) ?? expect.unreachable();
    const startedAt = Temporal.Now.instant();
    let questions = 0;
    let reads = 0;
    let elapsedMs = 0;
    const clock = spyOn(Temporal.Now, "instant").mockImplementation(() => {
      // Every answer is too old by the time somebody looks at it.
      elapsedMs += CORPUS_TOMBSTONE_PRIME_MAX_AGE_MS;
      return startedAt.add({ milliseconds: elapsedMs });
    });
    try {
      const census = corpusAstCensus({
        readBatch: async (after) => {
          await Promise.resolve();
          if (after !== undefined) {
            return [];
          }
          return [
            {
              id: "1",
              documentAst: {},
              astS3Key: formatCorpusLocation(location),
              adapterKey: "sk-courts",
              parserVersion: 17,
            },
          ];
        },
        readPayload: async (key, readTombstones) => {
          reads += 1;
          await readTombstones([key]);
          return null;
        },
        readTombstones: async () => {
          questions += 1;
          if (questions === 1) {
            return await Promise.resolve(new Set<string>());
          }
          return await Promise.reject(refused);
        },
        pause: async () => {},
      });
      expect(await rejectionOf(census)).toBe(refused);
      expect(reads).toBe(0);
    } finally {
      clock.mockRestore();
    }
  });

  test("counts schema failures separately from unreadable and absent payloads across cursor batches", async () => {
    expect(v.safeParse(persistedDocumentAstSchema, validAst).success).toBe(
      true,
    );
    expect(v.safeParse(persistedDocumentAstSchema, invalidAst).success).toBe(
      false,
    );
    const row = (
      id: string,
      documentAst: unknown,
      astS3Key: string | null,
    ) => ({
      id,
      documentAst,
      astS3Key,
      adapterKey: "sk-courts",
      parserVersion: 17,
    });
    const first = [row("1", validAst, null), row("2", invalidAst, null)];
    const second = [
      row("3", {}, "invalid"),
      row("4", {}, "unreadable"),
      row("5", {}, null),
    ];
    const cursors: (string | undefined)[] = [];
    let pauses = 0;
    const counts = await corpusAstCensus({
      readBatch: async (after) => {
        cursors.push(after);
        if (after === undefined) {
          return first;
        }
        if (after === "2") {
          return second;
        }
        return [];
      },
      readPayload: async (key) => {
        if (key === "invalid") {
          return invalidAst;
        }
        throw new CorpusPayloadUnavailableError({
          message: "Synthetic unreadable payload",
          documentId: "synthetic",
          key,
        });
      },
      readTombstones: async () => new Set(),
      pause: async () => {
        pauses++;
      },
    });
    expect(cursors).toEqual([undefined, "2", "5"]);
    expect(pauses).toBe(2);
    expect(counts).toEqual([
      {
        adapterKey: "sk-courts",
        parserVersion: 17,
        published: 5,
        valid: 1,
        invalid: 2,
        unreadable: 1,
        withoutAst: 1,
        paragraphNumbering: {
          reader: "leading-marker",
          court: 0,
          none: 1,
          noneButPrinted: 0,
        },
      },
    ]);
  });

  test("keeps adapter and parser-version counts distinct without exposing payloads", async () => {
    let read = false;
    const counts = await corpusAstCensus({
      readBatch: async () => {
        if (read) {
          return [];
        }
        read = true;
        return [
          {
            id: "1",
            adapterKey: "sk-courts",
            parserVersion: 18,
            astS3Key: null,
            documentAst: validAst,
          },
          {
            id: "2",
            adapterKey: "sk-courts",
            parserVersion: 17,
            astS3Key: null,
            documentAst: invalidAst,
          },
          {
            id: "3",
            adapterKey: "sk-us",
            parserVersion: null,
            astS3Key: null,
            documentAst: null,
          },
        ];
      },
      readPayload: async () => validAst,
      readTombstones: async () => new Set(),
      pause: async () => {},
    });
    expect(counts).toEqual([
      {
        adapterKey: "sk-courts",
        parserVersion: 17,
        published: 1,
        valid: 0,
        invalid: 1,
        unreadable: 0,
        withoutAst: 0,
        paragraphNumbering: {
          reader: "leading-marker",
          court: 0,
          none: 0,
          noneButPrinted: 0,
        },
      },
      {
        adapterKey: "sk-courts",
        parserVersion: 18,
        published: 1,
        valid: 1,
        invalid: 0,
        unreadable: 0,
        withoutAst: 0,
        paragraphNumbering: {
          reader: "leading-marker",
          court: 0,
          none: 1,
          noneButPrinted: 0,
        },
      },
      {
        adapterKey: "sk-us",
        parserVersion: null,
        published: 1,
        valid: 0,
        invalid: 0,
        unreadable: 0,
        withoutAst: 1,
        paragraphNumbering: {
          reader: "leading-marker",
          court: 0,
          none: 0,
          noneButPrinted: 0,
        },
      },
    ]);
    expect(JSON.stringify(counts)).not.toContain("Synthetic decision");
  });

  test("counts stored court numbers, their absence, and numbering left in the text, by source", async () => {
    const paragraph = (index: number, plainText: string, number?: number) => ({
      id: `b${String(index)}`,
      anchorId: `p-${String(index)}`,
      type: "paragraph",
      inlines: [{ type: "text", text: plainText }],
      plainText,
      ...(number === undefined ? {} : { number }),
    });
    const withBlocks = (blocks: readonly unknown[]) => ({
      ...validAst,
      blocks,
    });
    const reasons = [
      "Krajský soud žalobu zamítl.",
      "Stěžovatel podal kasační stížnost.",
      "Kasační stížnost není důvodná.",
    ];
    const numbered = withBlocks(
      reasons.map((text, index) => paragraph(index + 1, text, index + 1)),
    );
    const printed = withBlocks(
      reasons.map((text, index) =>
        paragraph(index + 1, `[${String(index + 1)}] ${text}`),
      ),
    );
    const unnumbered = withBlocks(
      reasons.map((text, index) => paragraph(index + 1, text)),
    );
    const rows = [
      { id: "1", adapterKey: "cz-nss", documentAst: numbered },
      { id: "2", adapterKey: "cz-nss", documentAst: printed },
      { id: "3", adapterKey: "cz-nss", documentAst: unnumbered },
      { id: "4", adapterKey: "eu-ecj", documentAst: numbered },
      { id: "5", adapterKey: "retired-source", documentAst: unnumbered },
    ].map((row) => ({ ...row, parserVersion: 1, astS3Key: null }));
    let read = false;
    const counts = await corpusAstCensus({
      readBatch: async () => {
        if (read) {
          return [];
        }
        read = true;
        return rows;
      },
      readPayload: async () => null,
      readTombstones: async () => new Set(),
      pause: async () => {},
    });
    expect(
      counts.map(({ adapterKey, valid, paragraphNumbering }) => ({
        adapterKey,
        valid,
        paragraphNumbering,
      })),
    ).toEqual([
      {
        adapterKey: "cz-nss",
        valid: 3,
        paragraphNumbering: {
          reader: "leading-marker",
          court: 1,
          none: 2,
          noneButPrinted: 1,
        },
      },
      {
        adapterKey: "eu-ecj",
        valid: 1,
        paragraphNumbering: {
          reader: "publisher-structure",
          court: 1,
          none: 0,
          noneButPrinted: 0,
        },
      },
      {
        adapterKey: "retired-source",
        valid: 1,
        paragraphNumbering: {
          reader: null,
          court: 0,
          none: 1,
          noneButPrinted: 0,
        },
      },
    ]);
  });
});
