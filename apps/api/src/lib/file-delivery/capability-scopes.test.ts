import { expect, test } from "bun:test";
import * as v from "valibot";

import { DELIVERY_CAPABILITY_SCOPES } from "@/api/lib/file-delivery/capability-scopes";
import { repositoryCapabilityCatalog } from "@/api/tests/helpers/repository-capability-catalog";

test("a delivery asks for every scope its capability has in the catalog", () => {
  const scopes = new Map(
    v
      .parse(
        v.array(
          v.object({
            id: v.string(),
            scope: v.string(),
            accountScope: v.optional(v.string()),
            additionalScopes: v.optional(v.array(v.string()), []),
          }),
        ),
        repositoryCapabilityCatalog,
      )
      .map(({ id, scope, accountScope = scope, additionalScopes }) => [
        id,
        [...new Set([scope, accountScope, ...additionalScopes])],
      ]),
  );
  const asked: Record<string, readonly string[]> = DELIVERY_CAPABILITY_SCOPES;
  expect(asked).toEqual(
    Object.fromEntries(
      Object.keys(asked).map((id) => [id, scopes.get(id) ?? []]),
    ),
  );
});
