import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import {
  RESOURCE_TYPE,
  resourceSetUpdatedRealtimeEvent,
} from "@stll/api-contract";

import { contactsKeys } from "@/lib/contacts/queries";
import { sellerProfilesKeys } from "@/lib/organization/seller-profiles";
import { billingCodesOptions } from "@/lib/workspaces/queries/billing-codes";
import { RATE_OWNER_SCOPE } from "@/lib/workspaces/queries/rate-owner";
import { rateReadGrantFor } from "@/lib/workspaces/queries/rate-read-grant";
import { resolvedRateOptions } from "@/lib/workspaces/queries/rates";

import { organizationEventQueryKeys } from "./realtime.logic";

const ORGANIZATION = "organization-one";

const startsWith = (key: readonly unknown[], prefix: readonly unknown[]) =>
  prefix.every((part, index) => key[index] === part);

describe("organizationEventQueryKeys", () => {
  test("a contact set change refreshes every contact list and page of the organization", () => {
    const [refreshed, ...rest] = organizationEventQueryKeys(
      resourceSetUpdatedRealtimeEvent(RESOURCE_TYPE.CONTACT),
      ORGANIZATION,
    );

    expect(rest).toEqual([]);
    expect(refreshed).toBeDefined();
    if (refreshed === undefined) {
      return;
    }
    for (const key of [
      contactsKeys.lists(ORGANIZATION),
      contactsKeys.list(ORGANIZATION, { type: "person", q: "" }),
      contactsKeys.byId(ORGANIZATION, "contact-one"),
    ]) {
      expect(startsWith(key, refreshed)).toBe(true);
    }
    expect(startsWith(contactsKeys.lists("organization-two"), refreshed)).toBe(
      false,
    );
  });

  test("a team or client rate card change refreshes every matter's rates and resolved rates", () => {
    for (const resourceType of [
      RESOURCE_TYPE.RATE_TABLE,
      RESOURCE_TYPE.RATE_ENTRY,
    ]) {
      const refreshed = organizationEventQueryKeys(
        resourceSetUpdatedRealtimeEvent(resourceType),
        ORGANIZATION,
      );
      for (const workspaceId of ["matter-one", "matter-two"]) {
        const resolved = resolvedRateOptions({
          grant:
            rateReadGrantFor({ role: "owner", billingAccess: false }) ??
            panic("An owner reads rates"),
          workspaceId,
          userId: "user-one",
          date: "2026-11-02",
          activityCode: "",
        }).queryKey;
        expect(refreshed.some((key) => startsWith(resolved, key))).toBe(true);
      }
    }
  });

  test("a team billing code change refreshes every matter's code lists", () => {
    const refreshed = organizationEventQueryKeys(
      resourceSetUpdatedRealtimeEvent(RESOURCE_TYPE.BILLING_CODE),
      ORGANIZATION,
    );
    for (const workspaceId of ["matter-one", "matter-two"]) {
      const list = billingCodesOptions(
        { scope: RATE_OWNER_SCOPE.MATTER, workspaceId },
        "activity",
      ).queryKey;
      expect(refreshed.some((key) => startsWith(list, key))).toBe(true);
    }
  });

  test("an issuer profile change refreshes that organization's profiles and logos", () => {
    const refreshed = organizationEventQueryKeys(
      resourceSetUpdatedRealtimeEvent(RESOURCE_TYPE.SELLER_PROFILE),
      ORGANIZATION,
    );
    for (const key of [
      sellerProfilesKeys.all(ORGANIZATION),
      [...sellerProfilesKeys.all(ORGANIZATION), "profile", "profile-one"],
    ]) {
      expect(refreshed.some((prefix) => startsWith(key, prefix))).toBe(true);
    }
    expect(
      refreshed.some((prefix) =>
        startsWith(sellerProfilesKeys.all("organization-two"), prefix),
      ),
    ).toBe(false);
  });

  test("a resource type without an organization-wide view refreshes nothing", () => {
    expect(
      organizationEventQueryKeys(
        resourceSetUpdatedRealtimeEvent(RESOURCE_TYPE.ENTITY),
        ORGANIZATION,
      ),
    ).toEqual([]);
  });
});
