import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  CHAT_DOCUMENT_PASSAGE_MAX_CHARS,
  parseCanonicalChatSourceCitationHref,
  replaceCanonicalChatSourceCitationHrefs,
  toChatSourceCitationHref,
} from "./chat-source-citations";
import { toSafeId } from "./safe-id";

const identity = {
  workspaceId: toSafeId<"workspace">("5f0c2f1e-8a4b-4c1d-9e2f-0a1b2c3d4e5f"),
  entityId: toSafeId<"entity">("6a1d3e2f-9b5c-4d2e-8f30-1b2c3d4e5f60"),
  entityVersionId: toSafeId<"entityVersion">(
    "7b2e4f30-ac6d-4e3f-9041-2c3d4e5f6071",
  ),
  fieldId: toSafeId<"field">("8c3f5041-bd7e-4f40-a152-3d4e5f607182"),
};

// What a model quotes from a matter document: any script, spacing a PDF
// leaves behind, typographic quotes, Markdown and href punctuation, and
// astral characters whose UTF-16 halves must stay paired through encoding.
const passageText = fc
  .array(
    fc.oneof(
      fc.constantFrom(
        "nájemné",
        "договор",
        "σύμβαση",
        "חוזה",
        "العقد",
        "契約",
        "pro-\nnájemce",
        "„uvozovky“",
        "«guillemets»",
        "') ](#x) :",
        "%20",
        "📄",
        " ",
        "\t",
      ),
      fc.string({ unit: "grapheme", maxLength: 6 }),
    ),
    { minLength: 1, maxLength: 24 },
  )
  .map((parts) => parts.join(" "))
  .filter(
    (text) =>
      text.trim().length > 0 && text.length <= CHAT_DOCUMENT_PASSAGE_MAX_CHARS,
  );

describe("document-version source citation hrefs", () => {
  test("chat source citation: document-version href round-trips its file type", async () => {
    const token = fc
      .array(
        fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz0123456789.+-".split("")),
        { minLength: 1, maxLength: 40 },
      )
      .map((characters) => characters.join(""));
    await assertProperty(
      "chat source citation: document-version href round-trips its file type",
      fc.property(token, token, (type, subtype) => {
        const target = {
          ...identity,
          type: "document-version" as const,
          mimeType: `${type}/${subtype}`,
        };
        const href = toChatSourceCitationHref(target);
        expect(parseCanonicalChatSourceCitationHref(href)).toEqual(target);
        expect(href).not.toMatch(/[\s()]/u);
        expect(
          replaceCanonicalChatSourceCitationHrefs(
            `See [the lease](${href}).`,
            ({ type: kind }) => kind,
          ),
        ).toBe("See [the lease](document-version).");
      }),
    );
  });
});

describe("pdf-passage source citation hrefs", () => {
  test("chat source citation: pdf-passage href round-trips its quote", async () => {
    await assertProperty(
      "chat source citation: pdf-passage href round-trips its quote",
      fc.property(passageText, (text) => {
        const target = { ...identity, type: "pdf-passage" as const, text };
        const href = toChatSourceCitationHref(target);
        expect(parseCanonicalChatSourceCitationHref(href)).toEqual(target);
        // The href is one Markdown link destination: no space, no paren.
        expect(href).not.toMatch(/[\s()]/u);
        expect(
          replaceCanonicalChatSourceCitationHrefs(
            `Viz [s. 1](${href}).`,
            (parsed) => (parsed.type === "pdf-passage" ? parsed.text : ""),
          ),
        ).toBe(`Viz [s. 1](${text}).`);
      }),
    );
  });

  test("a passage outside the bound never parses", () => {
    const tooLong = "a".repeat(CHAT_DOCUMENT_PASSAGE_MAX_CHARS + 1);
    const prefix = toChatSourceCitationHref({
      ...identity,
      type: "pdf-passage",
      text: "placeholder",
    }).replace(/[^:]+$/u, "");
    expect(
      parseCanonicalChatSourceCitationHref(`${prefix}${tooLong}`),
    ).toBeNull();
    expect(parseCanonicalChatSourceCitationHref(`${prefix}%20%20`)).toBeNull();
    expect(parseCanonicalChatSourceCitationHref(prefix)).toBeNull();
    expect(() =>
      toChatSourceCitationHref({
        ...identity,
        type: "pdf-passage",
        text: tooLong,
      }),
    ).toThrow(/Document passage href needs/u);
  });
});
