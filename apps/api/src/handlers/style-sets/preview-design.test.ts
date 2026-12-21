import { expect, test } from "bun:test";
import * as v from "valibot";

import blank from "@/api/handlers/entities/blank-document/create";
import fromStyleSet from "@/api/handlers/entities/create-document-from-style-set";
import { createSafeId } from "@/api/lib/branded-types";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import {
  createTestHandlerContext,
  NO_AUDIT,
  NO_DB,
} from "@/api/tests/helpers/handler-context";

import previewDesign from "./preview-design";

test("both creation paths accept one stationery selector and reject conflicting choices", () => {
  const name = "Lease amendments";
  for (const { schema, source } of [
    { schema: blank.config.body, source: { name } },
    {
      schema: fromStyleSet.config.body,
      source: { name, styleSetId: createSafeId<"styleSet">() },
    },
  ]) {
    expect(v.is(schema, source)).toBe(true);
    for (const applyLetterhead of [true, false]) {
      expect(v.is(schema, { ...source, applyLetterhead })).toBe(true);
      for (const stationery of [
        { type: "organization" },
        { type: "none" },
        { type: "named", id: Bun.randomUUIDv7() },
      ]) {
        expect(v.is(schema, { ...source, stationery })).toBe(true);
        expect(v.is(schema, { ...source, stationery, applyLetterhead })).toBe(
          false,
        );
      }
    }
    expect(
      v.is(schema, {
        ...source,
        starter: { contents: { heading: "Contents", placeholder: "Update" } },
      }),
    ).toBe(false);
  }
});

test("external collaborators cannot preview or select organization stationery", async () => {
  const external = {
    memberRole: sessionMemberRole("external"),
    safeDb: NO_DB,
    scopedDb: NO_DB,
    audit: NO_AUDIT,
  };
  for (const stationery of [
    { type: "organization" },
    { type: "named", id: Bun.randomUUIDv7() },
  ]) {
    const preview = await previewDesign.handler(
      createTestHandlerContext({
        ...external,
        body: { styleSetId: null, stationery },
      }),
    );
    expect(preview).toMatchObject({ code: 403 });
    const result = await blank.handler(
      createTestHandlerContext({
        ...external,
        body: { name: "Lease amendments", stationery },
      }),
    );
    expect(result).toMatchObject({ code: 403 });
  }
});
