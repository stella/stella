import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import createMessageExport from "@/api/handlers/chat/export/create";
import documentCompare from "@/api/handlers/documents/compare";
import exportInvoices from "@/api/handlers/invoices/export";
import invoicePdfExport from "@/api/handlers/invoices/pdf/export";
import exportSkill from "@/api/handlers/skills/export";
import fillTemplateHandler from "@/api/handlers/templates/fill";
import fillTemplateById from "@/api/handlers/templates/fills/download";

const TEXT_KEYS = ["includeText", "textCursor"] as const;

// Each route's own schema, narrowed to the text choice it shares.
const routeTextChoice = (
  schema:
    | v.ObjectSchema<v.ObjectEntries, undefined>
    | v.StrictObjectSchema<v.ObjectEntries, undefined>,
) => v.strictObject(v.pick(schema, TEXT_KEYS).entries);

// The value a route reads, compared as data.
const read = (schema: v.GenericSchema, input: unknown): unknown =>
  v.parse(schema, input);

const QUERY_ROUTES = {
  "invoices.pdf.export": invoicePdfExport.config.query,
  "skills.export": exportSkill.config.query,
  "templates.fill": fillTemplateHandler.config.query,
  "templates.fills.download": fillTemplateById.config.query,
};

const BODY_ROUTES = {
  "chat.export.create": createMessageExport.config.body,
  "documents.compare": documentCompare.config.body,
  "invoices.export": exportInvoices.config.body,
};

describe("a route's file text choice", () => {
  for (const [route, schema] of Object.entries(QUERY_ROUTES)) {
    const choice = routeTextChoice(schema);

    test(`${route} reads includeText and textCursor from the query string`, () => {
      expect(read(choice, { includeText: "true", textCursor: "0" })).toEqual({
        includeText: true,
        textCursor: 0,
      });
      expect(read(choice, { includeText: "false" })).toEqual({
        includeText: false,
      });
    });

    test(`${route} refuses a query value it cannot read exactly`, () => {
      for (const query of [
        { includeText: "1" },
        { includeText: "" },
        { textCursor: "-1" },
        { textCursor: "1.5" },
        { textCursor: "" },
      ]) {
        expect(v.safeParse(choice, query).success).toBe(false);
      }
      expect(Object.keys(schema.entries)).not.toContain("include_text");
      expect(Object.keys(schema.entries)).not.toContain("text_cursor");
    });
  }

  for (const [route, schema] of Object.entries(BODY_ROUTES)) {
    const choice = routeTextChoice(schema);

    test(`${route} reads includeText and textCursor from the body`, () => {
      expect(read(choice, { includeText: true, textCursor: 0 })).toEqual({
        includeText: true,
        textCursor: 0,
      });
      expect(v.safeParse(choice, { textCursor: -1 }).success).toBe(false);
      expect(Object.keys(schema.entries)).not.toContain("include_text");
      expect(Object.keys(schema.entries)).not.toContain("text_cursor");
    });
  }
});
