import { expect, test } from "bun:test";
import * as v from "valibot";

import { advertisedSchemas } from "./advertised-schema";

test("an optional never is not a command argument, but remains forbidden on the wire", () => {
  const body = v.object({
    reserved: v.exactOptional(v.never()),
    note: v.optional(v.string()),
    code: v.optional(v.pipe(v.string(), v.nonEmpty())),
    quantity: v.number(),
  });
  const advertised = advertisedSchemas({ body }).body;
  expect(advertised?.properties).toEqual({
    note: { type: "string" },
    code: { type: "string", minLength: 1 },
    quantity: { type: "number" },
  });
  expect(advertised?.required).toEqual(["quantity"]);
  expect(v.safeParse(body, { quantity: 1, reserved: "value" }).success).toBe(
    false,
  );
  expect(v.parse(body, { quantity: 1, unrelated: "value" })).toEqual({
    quantity: 1,
  });
});

test("required impossible fields and optional fields with valid alternatives stay visible", () => {
  const body = v.object({
    required: v.never(),
    alternative: v.optional(v.union([v.never(), v.string()])),
    nullable: v.optional(v.nullable(v.never())),
  });
  const advertised = advertisedSchemas({ body }).body;
  expect(advertised?.required).toEqual(["required"]);
  expect(advertised?.properties).toMatchObject({
    required: { not: {} },
    alternative: { anyOf: [{ not: {} }, { type: "string" }] },
    nullable: { anyOf: [{ not: {} }, { type: "null" }] },
  });
});
