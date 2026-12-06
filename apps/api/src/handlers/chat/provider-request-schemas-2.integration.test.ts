import { assertProperty } from "@stll/property-testing";

import { registerProviderRequestSchemaShard } from "@/api/tests/helpers/provider-request-schemas-shard";

registerProviderRequestSchemaShard({
  checkProperty: async (id, property, params) =>
    await assertProperty(id, property, params),
  file: import.meta.path,
  shard: 2,
});
