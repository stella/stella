import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import { ORGANIZATION_NAME_MAX_LENGTH } from "@stll/api-contract/organization-create";

import { getOrganizationSchema } from "@/lib/organization/utils";

describe("organization creation form", () => {
  test("only the name is asked for, without the space around it", () => {
    const schema = getOrganizationSchema();
    expect(v.parse(schema, { name: " New firm " })).toEqual({
      name: "New firm",
    });
    expect(v.safeParse(schema, { name: " \t\n " }).success).toBe(false);
    expect(
      v.safeParse(schema, {
        name: "a".repeat(ORGANIZATION_NAME_MAX_LENGTH + 1),
      }).success,
    ).toBe(false);
  });
});
