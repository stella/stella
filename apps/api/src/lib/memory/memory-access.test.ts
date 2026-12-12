import { describe, expect, test } from "bun:test";

import { resolveOrganizationMemoryExtractionConsent } from "@/api/lib/memory/memory-access";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

const createSettingsTx = (
  rows: readonly { enabled: boolean; enabledAt: Date | null }[],
) =>
  asTestRaw<
    Parameters<typeof resolveOrganizationMemoryExtractionConsent>[0]["tx"]
  >({
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => [...rows],
        }),
      }),
    }),
  });

describe("resolveOrganizationMemoryExtractionConsent", () => {
  const organizationId = mintAuthProviderId<"organization">();

  test("returns disabled when no organization_settings row exists", async () => {
    const result = await resolveOrganizationMemoryExtractionConsent({
      tx: createSettingsTx([]),
      organizationId,
    });
    expect(result).toEqual({ enabled: false, enabledAt: null });
  });

  test("returns disabled when memoryExtractionEnabled is false", async () => {
    const result = await resolveOrganizationMemoryExtractionConsent({
      tx: createSettingsTx([
        { enabled: false, enabledAt: new Date("2026-06-01T00:00:00.000Z") },
      ]),
      organizationId,
    });
    expect(result).toEqual({ enabled: false, enabledAt: null });
  });

  test("returns disabled when memoryExtractionEnabledAt is null", async () => {
    const result = await resolveOrganizationMemoryExtractionConsent({
      tx: createSettingsTx([{ enabled: true, enabledAt: null }]),
      organizationId,
    });
    expect(result).toEqual({ enabled: false, enabledAt: null });
  });

  test("returns enabled with the active consent timestamp", async () => {
    const enabledAt = new Date("2026-06-01T12:00:00.000Z");
    const result = await resolveOrganizationMemoryExtractionConsent({
      tx: createSettingsTx([{ enabled: true, enabledAt }]),
      organizationId,
    });
    expect(result).toEqual({ enabled: true, enabledAt });
  });
});
