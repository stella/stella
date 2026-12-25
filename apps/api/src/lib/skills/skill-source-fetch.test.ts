import { panic } from "better-result";
import { afterEach, expect, test } from "bun:test";

import { RUNTIME_MODE } from "@stll/runtime-mode";

import { safeOutboundFetchBytes } from "@/api/lib/auth/authorized-outbound-fetch";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import { setRuntimeModeForTesting } from "@/api/runtime-mode";

import {
  createSkillPackageFetchContext,
  registerSkillSourceFetch,
} from "./skill-package";

const elsewhere: typeof safeOutboundFetchBytes = async () =>
  await Promise.resolve(panic("Sent elsewhere"));
const currentFetch = () =>
  createSkillPackageFetchContext({ permit: grantThirdPartyOutboundPermit() })
    .requestBudget.fetchBytes;

afterEach(() => {
  registerSkillSourceFetch(safeOutboundFetchBytes);
});

test("skill sources are fetched through the registered fetcher", () => {
  expect(currentFetch()).toBe(safeOutboundFetchBytes);
  registerSkillSourceFetch(elsewhere);
  expect(currentFetch()).toBe(elsewhere);
});

test("no other fetcher can be registered outside local development", () => {
  const restore = setRuntimeModeForTesting({ mode: RUNTIME_MODE.strict });
  try {
    expect(() => registerSkillSourceFetch(elsewhere)).toThrow(
      "requires local development access",
    );
    expect(currentFetch()).toBe(safeOutboundFetchBytes);
  } finally {
    restore();
  }
});
