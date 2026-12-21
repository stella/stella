import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import { contactDataBoxSchema } from "@stll/api-contract/contact-write";
import { readContact } from "@stll/api-contract/read-contact";

import {
  contactMetadataForRead,
  mergeContactMetadata,
  normalizeContactMetadata,
} from "@/api/handlers/contacts/contact-metadata";

describe("contact metadata", () => {
  test("validates Czech data box IDs as seven alphanumeric characters", () => {
    expect(
      v.is(contactDataBoxSchema, {
        id: "abc1234",
        isPrimary: true,
      }),
    ).toBe(true);
    expect(
      v.is(contactDataBoxSchema, {
        id: "ABC1234",
        isPrimary: false,
      }),
    ).toBe(true);
    expect(
      v.is(contactDataBoxSchema, {
        id: "abc123",
        isPrimary: false,
      }),
    ).toBe(false);
    expect(
      v.is(contactDataBoxSchema, {
        id: "abc12345",
        isPrimary: false,
      }),
    ).toBe(false);
    expect(
      v.is(contactDataBoxSchema, {
        id: "abc-123",
        isPrimary: false,
      }),
    ).toBe(false);
  });

  const responseMetadata = readContact.response[200].entries.metadata;

  test("projects unversioned metadata through the contact detail response without rewriting stored values", () => {
    const dataBoxes = [{ id: "ABC1234", isPrimary: true }];
    const customFields = [{ id: "field-1", label: "Reference", value: "A1" }];
    const legacy = {
      dataBoxes,
      customFields,
      custom: { constructor: [true, null] },
      legacyKey: { reference: 23 },
    };
    expect(v.parse(responseMetadata, contactMetadataForRead(legacy))).toEqual({
      version: 1,
      dataBoxes,
      customFields,
      custom: { ...legacy.custom, legacyKey: legacy.legacyKey },
    });
    expect(legacy).not.toHaveProperty("version");
    expect(contactMetadataForRead({})).toEqual({ version: 1 });
  });

  test("keeps explicit versions intact for response validation", () => {
    const current = { version: 1, custom: { flag: true } };
    expect(contactMetadataForRead(null)).toBeNull();
    expect(contactMetadataForRead(current)).toBe(current);
    const future = { version: 2, extra: true };
    expect(contactMetadataForRead(future)).toBe(future);
    expect(v.is(responseMetadata, contactMetadataForRead(future))).toBe(false);
  });

  test("normalizes data box IDs before persistence", () => {
    expect(
      normalizeContactMetadata({
        customFields: [{ id: "field-1", label: "Reference", value: "A1" }],
        dataBoxes: [{ id: "ABC1234", isPrimary: true }],
      }),
    ).toEqual({
      customFields: [{ id: "field-1", label: "Reference", value: "A1" }],
      dataBoxes: [{ id: "abc1234", isPrimary: true }],
      version: 1,
    });
  });

  test("merges partial metadata updates into versioned metadata", () => {
    expect(
      mergeContactMetadata(
        {
          customFields: [{ id: "field-1", label: "Reference", value: "A1" }],
          legacyKey: true,
          version: 1,
        },
        {
          dataBoxes: [{ id: "ABC1234", isPrimary: true }],
        },
      ),
    ).toEqual({
      custom: { legacyKey: true },
      customFields: [{ id: "field-1", label: "Reference", value: "A1" }],
      dataBoxes: [{ id: "abc1234", isPrimary: true }],
      version: 1,
    });
  });
});
