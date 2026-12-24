import { Result } from "better-result";
import { expect, test } from "bun:test";
import { deepStrictEqual } from "node:assert";
import * as v from "valibot";

import {
  CONTACT_IMPORT_FIELDS,
  CONTACT_IMPORT_SCHEMA_VERSION,
} from "@stll/api-contract";
import {
  CONTACT_EXPORT_MEDIA_TYPES,
  matchesContactExportVariant,
  resolveContactExportVariant,
} from "@stll/api-contract/contact-export";
import { escapeCSV } from "@stll/spreadsheet/csv";

import { contactToPortableImport } from "@/api/handlers/contacts/contact-import-export";
import {
  inspectContactImportDocument,
  parseContactImportDocument,
  previewContactImport,
} from "@/api/handlers/contacts/contact-import-file";
import exportDirectory from "@/api/handlers/contacts/export";
import { selectedContactsSchema } from "@/api/handlers/contacts/selection/export";
import { createSafeId } from "@/api/lib/branded-types";
import { LIMITS } from "@/api/lib/limits";

test("the directory accepts only its advertised download formats or the default", () => {
  const { query, transport } = exportDirectory.config;
  expect(v.parse(query, {})).toEqual({});
  expect(transport.type).toBe("file-response");
  expect(transport.response.mediaTypes).toEqual([
    "text/csv; charset=utf-8",
    "application/json",
  ]);
  for (const [format, mediaType] of Object.entries(
    CONTACT_EXPORT_MEDIA_TYPES,
  )) {
    deepStrictEqual(v.parse(query, { format }), { format });
    expect(transport.response.mediaTypes).toContain(mediaType);
  }
  for (const format of ["", "pdf", "CSV", ["csv", "json"], null]) {
    expect(v.safeParse(query, { format }).success).toBe(false);
  }
});

test("the other advertised file type cannot satisfy a directory download", () => {
  for (const query of [{}, { format: "csv" }, { format: "json" }] as const) {
    const variant = resolveContactExportVariant(query);
    const json = "format" in query && query.format === "json";
    const expected = json ? "Application/JSON; charset=utf-8" : "Text/CSV";
    const swapped = json ? "text/csv" : "application/json";
    const file = (contentType: string) =>
      new Response("payload", { headers: { "content-type": contentType } });
    expect(matchesContactExportVariant(variant, file(expected))).toBe(true);
    for (const wrong of [
      file(swapped),
      file("application/octet-stream"),
      new Response(new Uint8Array([0])),
      new Response(null, { headers: { "content-type": expected } }),
      new Response("payload", {
        status: 201,
        headers: { "content-type": expected },
      }),
    ]) {
      expect(matchesContactExportVariant(variant, wrong)).toBe(false);
    }
  }
});

test("the portable export roundtrips through the mapping import suggests", () => {
  const portable = contactToPortableImport({
    type: "person",
    displayName: "Jane Doe",
    prefix: "Dr.",
    firstName: "Jane",
    middleName: null,
    lastName: "Doe",
    suffix: null,
    organizationName: null,
    emails: [{ type: "work", address: "jane@example.com", isPrimary: true }],
    phones: [{ type: "mobile", number: "+420123456789", isPrimary: true }],
    addresses: [
      {
        type: "office",
        line1: "Main 1",
        city: "Prague",
        country: "CZ",
        isPrimary: true,
      },
    ],
    notes: "Introduced by counsel",
    tags: ["client", "priority"],
    registrationNumber: null,
    taxId: null,
    dateOfBirthYear: 2000,
    dateOfBirthMonth: 2,
    dateOfBirthDay: 29,
    nationalityCodes: ["CZ", "BR"],
  });

  expect(Object.keys(portable)).toEqual([...CONTACT_IMPORT_FIELDS]);
  const document = parseContactImportDocument(
    `${CONTACT_IMPORT_FIELDS.join(",")}\n${CONTACT_IMPORT_FIELDS.map((field) => escapeCSV(portable[field])).join(",")}`,
  );
  expect(Result.isOk(document)).toBe(true);
  if (Result.isError(document)) {
    throw document.error;
  }

  // The export promises a re-import without a mapping step, so the preview
  // runs on what inspection suggests, never on a hand-written mapping.
  const suggested = inspectContactImportDocument(document.value).columns.map(
    ({ sourceIndex, targetField }) => ({ sourceIndex, targetField }),
  );
  expect(suggested).toEqual(
    CONTACT_IMPORT_FIELDS.map((targetField, sourceIndex) => ({
      sourceIndex,
      targetField,
    })),
  );
  const preview = previewContactImport({
    document: document.value,
    mapping: {
      version: CONTACT_IMPORT_SCHEMA_VERSION,
      defaultType: "person",
      generateDisplayName: false,
      taxIdScheme: "none",
      columns: suggested,
    },
  });
  expect(Result.isOk(preview)).toBe(true);
  if (Result.isError(preview)) {
    throw preview.error;
  }

  expect(preview.value).toMatchObject({
    errorCount: 0,
    validCount: 1,
    rows: [
      {
        contact: {
          displayName: "Jane Doe",
          emails: [{ address: "jane@example.com" }],
          phones: [{ number: "+420123456789" }],
          tags: ["client", "priority"],
          dateOfBirth: { precision: "day", year: 2000, month: 2, day: 29 },
          nationalityCodes: ["CZ", "BR"],
        },
      },
    ],
  });
});

test("a contact selection cannot be empty, malformed or larger than the export bound", () => {
  const id = createSafeId<"contact">();
  for (const contactIds of [
    [],
    [id, "invalid"],
    Array.from({ length: LIMITS.contactsCount + 1 }, () => id),
  ]) {
    expect(v.safeParse(selectedContactsSchema, { contactIds }).success).toBe(
      false,
    );
  }
  expect(
    v.safeParse(selectedContactsSchema, { contactIds: [id] }).success,
  ).toBe(true);
});
