import { expect, test } from "bun:test";

import { lookupByIco } from "@stll/business-registries/ares";

import {
  STAND_IN_COMPANY,
  withStandInRegister,
} from "@/api/dev/stand-in-company-registry";

const elsewhere = Object.assign(async () => new Response("elsewhere"), {
  preconnect: () => undefined,
});

test("the register's client reads the company the stand-in holds", async () => {
  const reach = globalThis.fetch;
  try {
    globalThis.fetch = withStandInRegister(elsewhere);
    const options = { observer: "unobserved" } as const;
    expect(await lookupByIco(STAND_IN_COMPANY.id, options)).toMatchObject({
      ico: STAND_IN_COMPANY.id,
      name: STAND_IN_COMPANY.name,
    });
    expect(await lookupByIco("27074358", options)).toBeNull();
  } finally {
    globalThis.fetch = reach;
  }
});

test("a request to another address is reached as before", async () => {
  const answer = await withStandInRegister(elsewhere)("https://example.test/");
  expect(await answer.text()).toBe("elsewhere");
});
