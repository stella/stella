import { Result } from "better-result";
import { expect, test } from "bun:test";

import { readFailureBrand } from "@stll/errors";

import { searchDesktopRegistry } from "@/api/handlers/desktop-registry/service";
import { toSafeId } from "@/api/lib/branded-types";
import { BUSINESS_REGISTRY_DISPATCH } from "@/api/lib/business-registries/dispatch";
import { scopedDbDouble } from "@/api/tests/helpers/test-transaction";

test("returns verified KRS candidates through desktop web name search", async () => {
  const result = await searchDesktopRegistry(
    {
      organizationId: toSafeId<"organization">("fixture-org"),
      userId: toSafeId<"user">("fixture-user"),
      scopedDb: scopedDbDouble(() => {
        throw new Error("format reads are injected in this test");
      }),
      testDependencies: {
        getOrganizationRegistryHandler: async () => ({
          ...BUSINESS_REGISTRY_DISPATCH.krs,
          lookup: async (id) => ({
            registry: "krs",
            id,
            name: "BIELAWSKA PETROCHEMIA SPÓŁKA AKCYJNA",
            legalForm: null,
            address: null,
            registryUrl: `https://example.invalid/krs/${id}`,
          }),
        }),
        loadWebSearch: async () =>
          Result.ok({
            provider: {
              name: "tavily",
              search: async () => ({
                results: [
                  {
                    id: "edge-result",
                    title: "BIELAWSKA PETROCHEMIA KRS 0001946305",
                    snippet: "Official company record",
                    url: "https://example.invalid/result",
                    source: "fixture",
                  },
                ],
              }),
            },
            observer: () => undefined,
          }),
        loadFormats: async () => ({
          formats: [],
          defaultFormatId: null,
          defaultFormatSource: null,
          defaultFormat: null,
        }),
      },
    },
    { registry: "krs", query: "bielawska petrochemia" },
  );

  expect(result.isOk()).toBe(true);
  if (result.isErr()) {
    throw result.error;
  }
  expect(result.value.results).toEqual([
    expect.objectContaining({
      id: "0001946305",
      name: "BIELAWSKA PETROCHEMIA SPÓŁKA AKCYJNA",
    }),
  ]);
});

test("classifies web search configuration failures", async () => {
  const result = await searchDesktopRegistry(
    {
      organizationId: toSafeId<"organization">("fixture-org"),
      userId: toSafeId<"user">("fixture-user"),
      scopedDb: scopedDbDouble(() => {
        throw new Error("configuration read failed");
      }),
      testDependencies: {
        getOrganizationRegistryHandler: async () =>
          BUSINESS_REGISTRY_DISPATCH.krs,
      },
    },
    { registry: "krs", query: "Fikcyjna Firma" },
  );

  expect(result.isErr()).toBe(true);
  if (result.isOk()) {
    throw new TypeError("expected a web search configuration failure");
  }
  expect(result.error).toMatchObject({
    status: 500,
    message: "Could not load web search configuration",
  });
  expect(readFailureBrand(result.error)).toEqual({
    reason: "unobserved_5xx",
    source: "instance",
  });
});
