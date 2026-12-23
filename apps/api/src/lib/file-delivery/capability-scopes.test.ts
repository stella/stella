import { expect, test } from "bun:test";
import * as v from "valibot";

import { DELIVERY_CAPABILITY_SCOPES } from "@/api/lib/file-delivery/capability-scopes";
import { repositoryCapabilityCatalog } from "@/api/tests/helpers/repository-capability-catalog";

test("a delivery asks for the scope its capability has in the catalog", () => {
  const scopes = new Map(
    v
      .parse(
        v.array(v.object({ id: v.string(), scope: v.string() })),
        repositoryCapabilityCatalog,
      )
      .map(({ id, scope }) => [id, scope]),
  );
  expect(
    Object.fromEntries(
      Object.keys(DELIVERY_CAPABILITY_SCOPES).map((id) => [id, scopes.get(id)]),
    ),
  ).toEqual(DELIVERY_CAPABILITY_SCOPES);
});
